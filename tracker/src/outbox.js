// Outbox: every write to Supabase goes through here, in order.
// Items are saved to disk, so nothing is lost if the internet drops
// or the computer restarts. They are sent as soon as the connection is back.

import fs from 'node:fs';
import path from 'node:path';

export class Outbox {
  constructor(dir, getClient, log = console, getOwner = () => null) {
    this.file = path.join(dir, 'outbox.json');
    this.failedFile = path.join(dir, 'outbox-failed.json');
    this.getClient = getClient;
    this.log = log;
    this.getOwner = getOwner;
    this.inFlight = null;
    this.failedCount = 0;
    this.items = [];
    this.busy = false;
    this.online = true;
    this.lastError = null;
    try { this.items = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.items = []; }
    try { this.failedCount = JSON.parse(fs.readFileSync(this.failedFile, 'utf8')).length; } catch {}
    // Migrate identifiable old queued items without ever crossing employee accounts.
    const owners = new Map();
    for (const item of this.items) {
      const row = Array.isArray(item.row) ? item.row[0] : item.row;
      item.owner ||= row?.user_id || (item.path && item.path.split('/')[0]) || null;
      if (item.owner && row?.id) owners.set(row.id, item.owner);
    }
    for (const item of this.items) item.owner ||= owners.get(item.id) || null;
  }

  save() {
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.items), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
  }

  // key: items with the same key replace each other while still waiting (e.g. heartbeats)
  add(item, key = null) {
    const owner = this.getOwner();
    if (!owner) throw new Error('Cannot queue data without an authenticated employee.');
    if (key) {
      const i = this.items.findIndex(x => x !== this.inFlight && x.owner === owner && x.key === key);
      if (i >= 0) { this.items[i] = { ...item, owner, key }; this.save(); this.flush(); return; }
    }
    this.items.push({ ...item, owner, key });
    this.save();
    this.flush();
  }

  get pending() { return this.items.filter(x => x.owner === this.getOwner()).length; }

  async flush() {
    if (this.busy) return;
    const client = this.getClient();
    if (!client) return;
    this.busy = true;
    try {
      const owner = this.getOwner();
      if (!owner) return;
      // Keep queued records for other users until that user signs in again.
      while (this.getOwner() === owner) {
        const item = this.items.find(x => x.owner === owner);
        if (!item) break;
        this.inFlight = item;
        const res = await this.send(client, item);
        this.inFlight = null;
        if (res === 'retry') { this.online = false; break; }
        this.online = true;
        if (res !== 'ok') this.keepFailed(item, res);
        this.items.splice(this.items.indexOf(item), 1);
        this.save();
      }
    } finally {
      this.inFlight = null;
      this.busy = false;
    }
  }

  keepFailed(item, error) {
    this.log.error('Outbox item rejected by server, set aside:', item.type, item.table, error);
    let failed = [];
    try { failed = JSON.parse(fs.readFileSync(this.failedFile, 'utf8')); } catch {}
    failed.push({ item, error: String(error), at: new Date().toISOString() });
    fs.writeFileSync(this.failedFile, JSON.stringify(failed), { mode: 0o600 });
    this.failedCount = failed.length;
  }

  // returns 'ok', 'retry' (network problem: try later) or an error message (server refused: skip)
  async send(client, item) {
    try {
      let error = null;
      if (item.type === 'insert') {
        ({ error } = item.table === 'app_usage' && Array.isArray(item.row) && item.row.every(x => x.event_id)
          ? await client.from(item.table).upsert(item.row, { onConflict: 'event_id', ignoreDuplicates: true })
          : await client.from(item.table).insert(item.row));
        if (error && error.code === '23505' && !Array.isArray(item.row) && item.row.id) error = null;          // already sent before
      } else if (item.type === 'upsert') {
        ({ error } = await client.from(item.table).upsert(item.row, { onConflict: item.onConflict }));
      } else if (item.type === 'update') {
        const result = await client.from(item.table).update(item.patch).eq('id', item.id).select('id');
        error = result.error;
        if (!error && !result.data?.length) return 'Update denied or record missing';
      } else if (item.type === 'screenshot') {
        // Never create a reference to an image whose upload was rejected.
        let row = item.row;
        if (fs.existsSync(item.file)) {
          ({ error } = await client.storage.from(item.bucket).upload(item.path, fs.readFileSync(item.file),
            { contentType: 'image/jpeg', upsert: false }));
          if (error && !isDuplicateStorage(error)) return isNetworkError(error) ? 'retry' : (error.message || 'Screenshot upload rejected');
        } else {
          return 'Screenshot file unavailable; IT review required';
        }
        ({ error } = await client.from('screenshots').insert(row));
        if (error?.code === '23505') error = null;
        if (!error) { try { fs.unlinkSync(item.file); } catch {} }
      } else if (item.type === 'upload') {
        if (!fs.existsSync(item.file)) return 'ok';                  // deleted before upload
        const body = fs.readFileSync(item.file);
        ({ error } = await client.storage.from(item.bucket)
          .upload(item.path, body, { contentType: 'image/jpeg', upsert: false }));
        if (isDuplicateStorage(error)) error = null;
        if (!error) { try { fs.unlinkSync(item.file); } catch {} }
      } else if (item.type === 'remove') {
        ({ error } = await client.storage.from(item.bucket).remove([item.path]));
      }
      if (!error) { this.lastError = null; return 'ok'; }
      this.lastError = error.message || String(error);
      return isNetworkError(error) ? 'retry' : this.lastError;
    } catch (e) {
      this.lastError = e.message;
      return 'retry';
    }
  }
}

function isNetworkError(error) {
  const msg = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  if (msg.includes('fetch failed') || msg.includes('network') || msg.includes('timeout')
      || msg.includes('enotfound') || msg.includes('econn') || msg.includes('jwt expired')) return true;
  if (error.code === 'PGRST301' || error.code === 'PGRST303') return true;   // sign-in token expired: refresh and retry
  const status = Number(error.status || error.statusCode || 0);
  if (status === 401 || status === 408 || status === 429 || status >= 500) return true;
  if (typeof error.code === 'string' && error.code) return false;
  return status === 0 || status === 401 || status === 408 || status === 429 || status >= 500;
}

function isDuplicateStorage(error) { return !!error && (String(error.statusCode || error.status || '') === '409' || /already exists|duplicate/i.test(error.message || '')); }
