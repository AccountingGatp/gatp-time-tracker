// GATP Time Tracker — main process
// Tracks time against client + task, measures keyboard/mouse activity,
// logs the app/window in use, and takes a screenshot at a random moment
// in every 10-minute block. Only while the timer is running.

import {
  app, BrowserWindow, Tray, Menu, ipcMain, powerMonitor, desktopCapturer, screen,
  Notification, nativeImage, dialog, shell, systemPreferences,
} from 'electron';
import { createClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Outbox } from './outbox.js';
import {AUTH_PROTOCOL, AUTH_CALLBACK, googleQuery, isWorkEmail, parseGoogleCallback, parseLaunchLink, isSupabaseAuthorizeUrl} from './google-auth.js';
import { blockStart, planScreenshots, effectiveSettings } from './screenshot-schedule.js';
import { normalizeSelection, validSelection } from './tracking-selection.js';
import { trackerWindowLayout } from './window-layout.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isMac = process.platform === 'darwin';
const SLOT_MIN = 10;                         // activity blocks are always 10 minutes, aligned to the clock

if (!app.requestSingleInstanceLock()) app.quit();

// ---------------------------------------------------------------- paths
const dataDir = app.getPath('userData');
const shotsDir = path.join(dataDir, 'pending-screenshots');
fs.mkdirSync(shotsDir, { recursive: true, mode: 0o700 });
const stateFile = path.join(dataDir, 'state.json');
const sessionFile = path.join(dataDir, 'session.json');
const userConfigFile = path.join(dataDir, 'config.json');

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); };
const log = {
  file: path.join(dataDir, 'tracker.log'),
  write(level, args) {
    const line = `${new Date().toISOString()} ${level} ${args.map(a => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
    try { fs.appendFileSync(this.file, line); } catch {}
    if (!app.isPackaged) process.stdout.write(line);
  },
  info(...a) { this.write('INFO', a); },
  error(...a) { this.write('ERROR', a); },
};

// ---------------------------------------------------------------- config
function loadConfig() {
  const built = readJson(path.join(__dirname, 'config.json'), {});
  const user = readJson(userConfigFile, {});
  return {
    supabaseUrl: built.supabaseUrl || user.supabaseUrl || '',
    supabaseAnonKey: built.supabaseAnonKey || user.supabaseAnonKey || '',
  };
}
let config = loadConfig();

// ---------------------------------------------------------------- supabase
let supabase = null;
let pendingGoogle = null;
let authMessage = '';
let authExchange = false;
let authStarting = false;
let pendingLaunchEmail = null;
let appReadyForAuth = false;
function makeClient() {
  if (!config.supabaseUrl || !config.supabaseAnonKey) return null;
  const storage = {
    getItem: k => readJson(sessionFile, {})[k] ?? null,
    setItem: (k, v) => { const s = readJson(sessionFile, {}); s[k] = v; writeJson(sessionFile, s); },
    removeItem: k => { const s = readJson(sessionFile, {}); delete s[k]; writeJson(sessionFile, s); },
  };
  return createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: { storage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, flowType: 'pkce' },
  });
}
supabase = makeClient();

const outbox = new Outbox(dataDir, () => (state.user && state.profile?.active === true ? supabase : null), log, () => state.user?.id || null);

// ---------------------------------------------------------------- state
const saved = readJson(stateFile, {});
const state = {
  user: null,                 // { id, email }
  profile: null,              // { full_name, role }
  settings: { screenshot_frequency: 0, screenshots_enabled: false, blur_screenshots: true, notify_screenshots: true, capture_all_monitors: true, app_usage_enabled: false, website_usage_enabled: false, idle_minutes: 5, task_selection_enabled: false, work_notes_enabled: false, company_name: 'GATP Solutions' },
  screenshotPlan: null, settingsLoaded: false, locked: false,
  clients: [],
  tasks: [],
  selection: saved.selection || { clientId: null, taskId: null, note: '' },
  running: null,              // { id, clientId, taskId, note, startedAt }
  slot: null,                 // current 10-minute block
  idle: { since: null, prompting: false },
  lastShot: null,             // { id, path, file, thumb, takenAt, deleted }
  todayServerSeconds: 0,
  todayLocal: {},             // entry id -> seconds tracked this session
  autoLaunch: saved.autoLaunch !== false,
  error: null,
  lastTickAt: Date.now(),
};

function persist() {
  writeJson(stateFile, {
    selection: state.selection,
    autoLaunch: state.autoLaunch,
    googleAutoStarted: saved.googleAutoStarted === true,
    running: state.running,
    lastTickAt: state.lastTickAt,
    owner: state.user?.id || saved.owner || null,
    screenshotPlan: state.screenshotPlan,
    lastShot: state.lastShot && { ...state.lastShot, thumb: null },
  });
}

// ---------------------------------------------------------------- windows & tray
let win = null;
let dashWin = null;
let tray = null;
let quitting = false;
let compactMode = false;
let appliedLayout = '';
let lastSignedIn = false;
let settingLayout = false;

function syncWindowLayout() {
  if (!win || win.isDestroyed()) return;
  const signedIn = !!state.user;
  if (signedIn !== lastSignedIn) {
    compactMode = false;
    lastSignedIn = signedIn;
    appliedLayout = '';
  }
  const layout = trackerWindowLayout({
    signedIn, compact:compactMode,
    taskSelection:state.settings.task_selection_enabled === true,
    workNotes:state.settings.work_notes_enabled === true,
  });
  const signature = `${signedIn}:${layout.compact}:${layout.width}:${layout.height}`;
  if (signature === appliedLayout || settingLayout || win.isMaximized() || win.isMinimized()) return;
  appliedLayout = signature;
  win.setContentSize(layout.width,layout.height);
}

function setCompactMode(value) {
  if (!win || win.isDestroyed() || !state.user) return;
  settingLayout = true;
  compactMode = value === true;
  if (win.isMaximized() && compactMode) win.unmaximize();
  settingLayout = false;
  appliedLayout = '';
  syncWindowLayout();
  sendState();
}


function createWindow() {
  win = new BrowserWindow({
    width: 400, height: 450, useContentSize: true, minWidth: 340, minHeight: 250,
    resizable: true, maximizable: true, fullscreenable: false,
    title: 'GATP Time Tracker', show: false, backgroundColor: '#f6f7f9',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.once('ready-to-show', () => { if (!process.argv.includes('--hidden')) win.show(); });
  win.on('maximize', () => { compactMode=false; appliedLayout=''; sendState(); });
  win.on('unmaximize', () => {
    if (!settingLayout && state.user) { compactMode=true; appliedLayout=''; sendState(); }
  });
  // Normal OS minimize still sends the app to the taskbar/dock. Restoring it
  // returns to the compact timer. The in-app minus button keeps it visible.
  win.on('restore', () => {
    if (state.user && !win.isMaximized()) setCompactMode(true);
    else sendState();
  });
  win.on('close', e => {
    if (!quitting) { e.preventDefault(); win.hide(); if (isMac) app.dock?.hide(); }
  });
}

function showWindow() {
  if (!win) return;
  if (isMac) app.dock?.show();
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}

function trayImage(running) {
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets', running ? 'tray-on.png' : 'tray-off.png'));
  return img.resize({ width: 16, height: 16 });
}

function createTray() {
  tray = new Tray(trayImage(false));
  tray.setToolTip('GATP Time Tracker');
  tray.on('click', showWindow);
  updateTray();
}

function updateTray() {
  if (!tray) return;
  const r = state.running;
  tray.setImage(trayImage(!!r));
  const label = r ? `Tracking: ${clientName(r.clientId)}${r.taskId?' — '+taskName(r.taskId):''}` : 'Timer stopped';
  tray.setToolTip(`GATP Time Tracker\n${label}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label, enabled: false },
    { type: 'separator' },
    r ? { label: 'Stop timer', click: () => stopTimer() }
      : { label: 'Start timer', enabled: !!(state.user && state.settingsLoaded && validSelection(state.selection,state.settings,state.clients,state.tasks)), click: () => startTimer(state.selection) },
    { label: 'Open tracker', click: showWindow },
    { label: 'Compact timer', enabled: !!state.user, click: () => {showWindow();setCompactMode(true);} },
    { label: 'Expand tracker', enabled: !!state.user, click: () => {showWindow();setCompactMode(false);} },
    { type: 'separator' },
    ...trackerMenuItems(),
  ]));
}

// ---------------------------------------------------------------- helpers
const clientName = id => state.clients.find(c => c.id === id)?.name || '—';
const taskName = id => state.tasks.find(t => t.id === id)?.name || '—';
const slotStartOf = blockStart;
const iso = ms => new Date(ms).toISOString();
const dayKey = ms => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function sendState() {
  if (!win || win.isDestroyed()) return;
  syncWindowLayout();
  const r = state.running;
  const now = Date.now();
  const runningSec = r ? Math.max(0, Math.round((now - r.startedAt) / 1000)) : 0;
  const localSec = Object.entries(state.todayLocal).reduce((a, [id, s]) => a + (r && id === r.id ? 0 : s), 0);
  win.webContents.send('state', {
    compact: compactMode && !!state.user,
    configured: !!supabase,
    authPending: !!pendingGoogle || authExchange || authStarting, authMessage,
    user: state.user, profile: state.profile,
    clients: state.clients.filter(c => c.active),
    tasks: state.tasks.filter(t => t.active),
    selection: state.selection,
    taskSelectionEnabled: state.settings.task_selection_enabled === true,
    workNotesEnabled: state.settings.work_notes_enabled === true,
    running: r && { ...r, seconds: runningSec },
    todaySeconds: state.todayServerSeconds + localSec + runningSec,
    slotActivity: state.slot && state.slot.tracked > 0 ? Math.round(100 * state.slot.active / state.slot.tracked) : null,
    idle: state.idle.since ? Math.round((now - state.idle.since) / 60000) : null,
    screenshotsEnabled: state.settings.screenshots_enabled,
    screenshotFrequency: state.settings.screenshot_frequency,
    canTrack: state.profile?.active === true && state.settingsLoaded,
    syncError: outbox.lastError,
    failedCount: outbox.failedCount,
    pending: outbox.pending,
    online: outbox.online,
    error: state.error,
    autoLaunch: state.autoLaunch,
    needsScreenPermission: isMac && systemPreferences.getMediaAccessStatus('screen') !== 'granted',
    company: state.settings.company_name,
    version: app.getVersion(),
  });
}

// ---------------------------------------------------------------- sign in
async function afterSignIn(user) {
  Object.assign(saved, readJson(stateFile, {}));
  if(saved.owner!==user.id)state.selection={clientId:null,taskId:null,note:''};
  state.user = { id: user.id, email: user.email };
  state.profile = null; state.settingsLoaded = false;
  state.screenshotPlan = saved.owner === user.id && saved.screenshotPlan?.start === blockStart(Date.now()) ? saved.screenshotPlan : null;
  state.lastShot = saved.owner === user.id ? (saved.lastShot || null) : null;
  state.todayLocal = {}; state.todayServerSeconds = 0;
  state.error = null;
  await loadReferenceData();
  if (state.profile?.active !== true) { sendState(); return; }
  recoverUnfinished();
  await refreshToday();
  outbox.flush();
  updateTray();
  sendState();
}

async function loadReferenceData() {
  if (!state.user) return;
  const owner = state.user.id;
  const [p, s, c, t] = await Promise.all([
    supabase.from('profiles').select('*').eq('id', state.user.id).maybeSingle(),
    supabase.from('settings').select('*').eq('id', 1).maybeSingle(),
    supabase.from('clients').select('id, name, active').order('name'),
    supabase.from('tasks').select('id, client_id, name, active').order('name'),
  ]);
  if (state.user?.id !== owner) return;
  if (!p.error && !p.data) {
    state.running=null;state.slot=null;state.idle={since:null,prompting:false};persist();updateTray();
    if (dashWin && !dashWin.isDestroyed()) dashWin.destroy();
    await supabase.auth.signOut({scope:'local'}).catch(()=>{});
    state.user=null;state.profile=null;state.settingsLoaded=false;state.settings.screenshots_enabled=false;
    setAuthMessage('Please sign in with your GATP Google account.');return;
  }
  if (p.data) state.profile = p.data;
  if (s.data && p.data && typeof s.data.screenshot_frequency === 'number') {
    const prior = state.settings.screenshot_frequency;
    state.settings = effectiveSettings(s.data, p.data);
    state.selection=normalizeSelection(state.selection,state.settings);
    state.settingsLoaded = true;
    if (state.running && prior !== state.settings.screenshot_frequency) {
      // Apply newly changed frequency at the next 10-minute boundary; disabling is immediate.
      if (!state.settings.screenshots_enabled && state.screenshotPlan) state.screenshotPlan.times = [];
    }
  } else if (!state.settingsLoaded) {
    state.error = 'Tracking settings unavailable. Check the database setup and connection.';
  }
  if (c.data) { state.clients = c.data; writeJson(path.join(dataDir, 'clients-cache.json'), c.data); }
  else state.clients = readJson(path.join(dataDir, 'clients-cache.json'), state.clients);
  if (t.data) { state.tasks = t.data; writeJson(path.join(dataDir, 'tasks-cache.json'), t.data); }
  else state.tasks = readJson(path.join(dataDir, 'tasks-cache.json'), state.tasks);
  if (state.profile && state.profile.active === false) {
    state.error = 'Your account has been deactivated. Please contact your manager.';
    if (state.running) { state.running=null;state.slot=null;state.idle={since:null,prompting:false};persist();updateTray(); }
    if (dashWin && !dashWin.isDestroyed()) dashWin.destroy();
    state.settingsLoaded=false;state.settings.screenshots_enabled=false;sendState();
  } else if (state.settingsLoaded) state.error = null;
}

async function refreshToday() {
  if (!state.user) return;
  const owner = state.user.id;
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const { data, error } = await supabase.from('v_time_entries')
    .select('id, seconds').eq('user_id', state.user.id).gte('started_at', start.toISOString());
  if (error || !data || state.user?.id !== owner) return;
  // count server entries except the ones this session is already counting itself
  state.todayServerSeconds = data.filter(e => !(e.id in state.todayLocal)).reduce((a, e) => a + (e.seconds || 0), 0);
}

const setAuthMessage = message => {authMessage=message;sendState();};
function clearGooglePending() {
  if(pendingGoogle?.timer) clearTimeout(pendingGoogle.timer);
  pendingGoogle=null;
}

async function startGoogleSignIn(expectedEmail=null,chooseAccount=false) {
  if (!supabase) return {error:'Tracker is not configured.'};
  if (state.user || pendingGoogle || authStarting || authExchange) return {error:'Sign-in is already in progress.'};
  authStarting=true;
  setAuthMessage('Opening Google in your browser…');
  try {
    const attempt={expires:Date.now()+5*60_000,timer:null,expectedEmail};
    const {data,error}=await supabase.auth.signInWithOAuth({
      provider:'google',options:{redirectTo:AUTH_CALLBACK,skipBrowserRedirect:true,queryParams:googleQuery(expectedEmail,chooseAccount)}
    });
    if(error || !data?.url || !isSupabaseAuthorizeUrl(data.url, config.supabaseUrl)) throw new Error(error?.message||'Google sign-in could not be started.');
    pendingGoogle=attempt;
    attempt.timer=setTimeout(()=>{
      if(pendingGoogle===attempt){clearGooglePending();setAuthMessage('Google sign-in timed out. Please try again.');}
    },5*60_000);
    await shell.openExternal(data.url);
    if(pendingGoogle===attempt)setAuthMessage('Complete Google sign-in in your browser, then return to GATP Time Tracker.');
    return {ok:true};
  } catch(e) {
    clearGooglePending();
    setAuthMessage('Could not open Google sign-in. Please try again or contact your administrator.');
    return {error:authMessage};
  } finally {authStarting=false;sendState();}
}
ipcMain.handle('google-sign-in',()=>startGoogleSignIn(null,true));

ipcMain.handle('cancel-google-sign-in', ()=>{
  if(authExchange||authStarting)return {error:'Please wait for the sign-in request to finish.'};
  clearGooglePending();setAuthMessage('Google sign-in cancelled.');return {ok:true};
});

async function handleGoogleCallback(raw) {
  const parsed=parseGoogleCallback(raw);
  if(!parsed || !pendingGoogle || pendingGoogle.expires<Date.now() || authExchange || state.user)return;
  const expectedEmail=pendingGoogle.expectedEmail;
  clearGooglePending();
  if(parsed.error){setAuthMessage(parsed.error);return;}
  authExchange=true;setAuthMessage('Finishing Google sign-in…');
  try {
    const {data,error}=await supabase.auth.exchangeCodeForSession(parsed.code);
    if(error || !data?.user)throw new Error('Unable to verify the Google sign-in.');
    if(!isWorkEmail(data.user.email)) {await supabase.auth.signOut({scope:'local'});throw new Error('Only @gatpsolutions.com Google accounts are permitted.');}
    if(expectedEmail&&data.user.email.toLowerCase()!==expectedEmail){await supabase.auth.signOut({scope:'local'});throw new Error('Choose the same GATP Google account as the website.');}
    const result=await finishLogin(data.user);
    setAuthMessage(result.error||'');
  } catch(e) {setAuthMessage(e.message||'Google sign-in could not be completed.');}
  finally {authExchange=false;sendState();showWindow();}
}

async function finishLogin(user) {
  await afterSignIn(user);
  if (state.profile?.active !== true) {
    await supabase.auth.signOut({scope:'local'});
    state.user=null;state.profile=null;state.settingsLoaded=false;sendState();
    return {error:'Sign in with your GATP Google account, or contact your administrator if your account is deactivated.'};
  }
  return {ok:true};
}
async function signOutDesktop() {
  if (state.running) {
    const answer = await dialog.showMessageBox(win,{type:'question',buttons:['Stop timer and sign out','Cancel'],defaultId:1,cancelId:1,message:'Your timer is running.',detail:'Signing out will stop this timer.'});
    if (answer.response !== 0) return;
  }
  clearGooglePending();authMessage='';
  if (state.running) await stopTimer();
  await Promise.race([outbox.flush(), new Promise(r => setTimeout(r, 4000))]);
  if (dashWin && !dashWin.isDestroyed()) dashWin.destroy();
  await supabase.auth.signOut({scope:'local'}).catch(() => {});
  state.user = null; state.profile = null; state.settingsLoaded = false; state.lastShot = null; state.todayLocal = {}; state.todayServerSeconds = 0;
  updateTray(); sendState();
}
ipcMain.handle('sign-out', () => signOutDesktop());

ipcMain.handle('save-config', async (_e, { supabaseUrl, supabaseAnonKey }) => {
  const url = new URL(supabaseUrl.trim());
  const key = supabaseAnonKey.trim();
  let ok = /^sb_publishable_[A-Za-z0-9_-]+$/.test(key);
  try { ok ||= key.split('.').length === 3 && JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString()).role === 'anon'; } catch {}
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !ok) return { error: 'Use an HTTPS project URL and the public publishable/anon key only.' };
  writeJson(userConfigFile, { supabaseUrl: url.origin, supabaseAnonKey: key });
  config = loadConfig();
  supabase = makeClient();
  sendState();
  return { ok: !!supabase };
});

// ---------------------------------------------------------------- timer
function newSlot(now) {
  const start = slotStartOf(now);
  const end = start + SLOT_MIN * 60000;
  if (!state.screenshotPlan || state.screenshotPlan.start !== start) {
    state.screenshotPlan = { start, times: planScreenshots(start, state.settings.screenshot_frequency, now) };
  }
  state.screenshotPlan.times = state.screenshotPlan.times.filter(at => at >= now);
  state.slot = { start, end, tracked: 0, active: 0, apps: new Map() };
}

function flushSlot(final) {
  const r = state.running, s = state.slot;
  if (!r || !s || s.tracked === 0) return;
  outbox.add({
    type: 'upsert', table: 'activity_slots', onConflict: 'time_entry_id,slot_start',
    row: { user_id: state.user.id, time_entry_id: r.id, slot_start: iso(s.start), tracked_seconds: s.tracked, active_seconds: s.active },
  }, `slot:${r.id}:${s.start}`);
  if (final && s.apps.size) {
    const rows = [...s.apps.values()].map(a => ({
      event_id: crypto.randomUUID(), user_id: state.user.id, time_entry_id: r.id, slot_start: iso(s.start),
      app_name: a.app, window_title: a.title, url: a.url, seconds: a.seconds,
    }));
    outbox.add({ type: 'insert', table: 'app_usage', row: rows });
    s.apps.clear();
  }
}

async function startTimer(selection) {
  const {clientId,taskId,note}=normalizeSelection(selection,state.settings);
  if (!state.user || state.locked || !clientId) return { error: 'Choose a project first.' };
  if (state.profile?.active !== true || !state.settingsLoaded) return { error: state.error || 'Connect to the server to verify your account and tracking settings.' };
  if (!validSelection({clientId,taskId,note},state.settings,state.clients,state.tasks)) return {error:state.settings.task_selection_enabled?'Select an active project and a valid task.':'Select an active project.'};
  if (state.running) await stopTimer();
  const now = Date.now();
  state.selection = { clientId, taskId, note: note || '' };
  state.running = { id: crypto.randomUUID(), clientId, taskId, note: note || '', startedAt: now, owner: state.user.id };
  state.todayLocal[state.running.id] = 0;
  state.idle = { since: null, prompting: false };
  state.lastTickAt = now;
  newSlot(now);
  outbox.add({
    type: 'insert', table: 'time_entries',
    row: { id: state.running.id, user_id: state.user.id, client_id: clientId, task_id: taskId,
           note: note || null, started_at: iso(now), last_seen_at: iso(now), source: 'tracker' },
  });
  persist(); updateTray(); sendState();
  log.info('Timer started', clientName(clientId), taskName(taskId));
  return { ok: true };
}

async function stopTimer(at = Date.now()) {
  const r = state.running;
  if (!r) return;
  const end = Math.max(at, r.startedAt);
  if (state.slot) {
    state.slot.tracked = Math.max(0, Math.min(state.slot.tracked, Math.round((end - Math.max(r.startedAt,state.slot.start)) / 1000)));
    state.slot.active = Math.min(state.slot.active, state.slot.tracked);
  }
  flushSlot(true);
  state.todayLocal[r.id] = Math.round((end - r.startedAt) / 1000);
  outbox.add({ type: 'update', table: 'time_entries', id: r.id, patch: { ended_at: iso(end), last_seen_at: iso(end) } }, `hb:${r.id}`);
  state.running = null; state.slot = null; state.idle = { since: null, prompting: false };
  persist(); updateTray(); sendState();
  log.info('Timer stopped');
}

ipcMain.handle('start', (_e, sel) => startTimer(sel));
ipcMain.handle('stop', () => stopTimer());
ipcMain.handle('select', async (_e, sel) => {
  state.selection = normalizeSelection({...state.selection,...sel},state.settings);
  persist();
  // A project switch closes the old entry and starts a new valid one. When
  // tasks are enabled and a new task is needed, wait for the user to start.
  const r=state.running;
  if(r&&(state.selection.clientId!==r.clientId || (state.settings.task_selection_enabled&&state.selection.taskId!==r.taskId))){
    if(validSelection(state.selection,state.settings,state.clients,state.tasks)) await startTimer(state.selection);
    else await stopTimer();
  }
  updateTray(); sendState();
});

// recover from a crash / forced shutdown while the timer was running
function recoverUnfinished() {
  if (!saved.running || !state.user || (saved.running.owner || saved.owner) !== state.user.id) return;
  const end = Math.max(saved.running.startedAt, saved.lastTickAt || saved.running.startedAt);
  outbox.add({ type: 'update', table: 'time_entries', id: saved.running.id, patch: { ended_at: iso(end), last_seen_at: iso(end) } }, `hb:${saved.running.id}`);
  log.info('Closed entry left open by previous session', saved.running.id);
  state.lastShot = saved.lastShot || null;
  saved.running = null;
  persist();
}

// ---------------------------------------------------------------- the 1-second loop
let tickCount = 0;
let windowBusy = false;

async function tick() {
  const now = Date.now();
  const gap = now - state.lastTickAt;
  state.lastTickAt = now;
  tickCount++;
  const r = state.running;
  if (!r) { if (tickCount % 5 === 0) sendState(); return; }

  // computer was asleep (loop paused): end the entry when it stopped
  if (gap > 120000) { await stopTimer(now - gap); return; }

  if (now >= state.slot.end) { flushSlot(true); newSlot(now); persist(); }
  const s = state.slot;
  const idleSec = powerMonitor.getSystemIdleTime();
  const idleLimit = Math.max(1, state.settings.idle_minutes || 5) * 60;

  if (idleSec >= idleLimit) {
    const end = Math.max(r.startedAt, now - idleSec * 1000);
    await stopTimer(end);
    if (Notification.isSupported()) new Notification({title:'Timer stopped automatically',body:'Idle time was excluded. Ask your administrator if a correction is needed.',silent:true}).show();
    return;
  }

  const secs = Math.max(0, Math.min(5, Math.round(gap / 1000)));
  s.tracked = Math.min(600, Math.round((now - Math.max(r.startedAt,s.start)) / 1000));
  if (!state.idle.since && !state.locked) {
    if (idleSec < 1) s.active = Math.min(s.tracked, s.active + Math.min(1, secs));
    state.todayLocal[r.id] = Math.round((now - r.startedAt) / 1000);

    if (tickCount % 5 === 0 && !windowBusy && state.settings.app_usage_enabled && !state.locked) recordActiveWindow(5);
  }

  // Consume every due point once even when idle or locked. Never catch up missed screenshots.
  const due = state.screenshotPlan?.times || [];
  while (due.length && due[0] <= now) {
    const planned = due.shift();
    persist(); // consume the point durably before requesting screen capture
    if (now - planned < 5000 && state.settings.screenshots_enabled && !state.idle.since && !state.locked && idleSec < idleLimit)
      takeScreenshot().catch(e => log.error('Screenshot failed', e));
  }

  if (tickCount % 60 === 0) {
    outbox.add({ type: 'update', table: 'time_entries', id: r.id, patch: { last_seen_at: iso(now) } }, `hb:${r.id}`);
    flushSlot(false);
    persist();
  }
  
  sendState();
}

let getActiveWindow = null;
async function recordActiveWindow(seconds) {
  windowBusy = true;
  const recordingSlot = state.slot; const recordingRun = state.running;
  try {
    if (!getActiveWindow) ({ activeWindow: getActiveWindow } = await import('get-windows'));
    const w = await getActiveWindow({ accessibilityPermission: false, screenRecordingPermission: true });
    const s = state.slot;
    if (!w || !s || s !== recordingSlot || state.running !== recordingRun || !state.settings.app_usage_enabled || state.idle.since || state.locked) return;
    const appName = (w.owner?.name || 'Unknown').slice(0, 120);
    const title = ''; // avoid collecting potentially sensitive document or browser tab titles
    let url = null;
    if (state.settings.website_usage_enabled && w.url) { try { url = new URL(w.url).hostname.slice(0, 253) || null; } catch {} }
    const key = `${appName}\u0000${title}\u0000${url || ''}`;
    const a = s.apps.get(key) || { app: appName, title, url, seconds: 0 };
    a.seconds += seconds;
    s.apps.set(key, a);
    s.lastApp = appName;
  } catch (e) {
    if (tickCount % 600 === 0) log.error('Active window lookup failed', e.message);
  } finally {
    windowBusy = false;
  }
}

// ---------------------------------------------------------------- screenshots
let captureBusy = false;
async function takeScreenshot() {
  const r = state.running, s = state.slot, userId = state.user?.id;
  const canCapture = () => !!(r && s && userId && state.running === r && state.slot === s && state.user?.id === userId && state.settingsLoaded && state.settings.screenshots_enabled && !state.idle.since && !state.locked && powerMonitor.getSystemIdleState(Math.max(1, state.settings.idle_minutes || 5) * 60) === 'active');
  if (captureBusy || !canCapture()) return;
  if (isMac && systemPreferences.getMediaAccessStatus('screen') !== 'granted') return;

  captureBusy = true;
  try {
  const displays = screen.getAllDisplays();
  const maxW = Math.max(...displays.map(d => d.size.width * d.scaleFactor));
  const maxH = Math.max(...displays.map(d => d.size.height * d.scaleFactor));
  const scale = Math.min(1, 1600 / maxW);
  const sources = await desktopCapturer.getSources({
    types: ['screen'], thumbnailSize: { width: Math.round(maxW * scale), height: Math.round(maxH * scale) },
  });
  if (!canCapture()) return;
  const takenAt = Date.now();
  const activity = s.tracked > 0 ? Math.round(100 * s.active / s.tracked) : 0;
  let first = null;

  const selected = state.settings.capture_all_monitors ? sources : sources.filter(src => src.display_id === String(screen.getPrimaryDisplay().id)).slice(0, 1);
  for (const [index, src] of selected.entries()) {
    let img = src.thumbnail;
    if (img.isEmpty()) continue;
    const { width } = img.getSize();
    if (width > 1600) img = img.resize({ width: 1600, quality: 'good' });
    if (state.settings.blur_screenshots) {
      const w = img.getSize().width;
      img = img.resize({ width: Math.round(w / 10), quality: 'good' }).resize({ width: Math.min(w, 1280), quality: 'good' });
    }
    const id = crypto.randomUUID();
    const storagePath = `${userId}/${dayKey(takenAt)}/${id}.jpg`;
    const file = path.join(shotsDir, `${id}.jpg`);
    fs.writeFileSync(file, img.toJPEG(55), { mode: 0o600 });
    outbox.add({
      type: 'screenshot', table: 'screenshots', bucket: 'screenshots', path: storagePath, file,
      row: { id, user_id: state.user.id, time_entry_id: r.id, taken_at: iso(takenAt), storage_path: storagePath,
             screen_index: index, activity_pct: activity, app_name: s.lastApp || null },
    });
    if (!first) first = { id, path: storagePath, file, thumb: img.resize({ width: 320 }).toDataURL(), takenAt, deleted: false, extra: [] };
    else first.extra.push({ id, path: storagePath, file });
  }
  if (!first) return;
  state.lastShot = first;
  persist(); sendState();
  if (state.settings.notify_screenshots && Notification.isSupported()) {
    new Notification({ title: 'Screenshot taken', body: 'Your screenshot has been captured and will sync automatically.', silent: true }).show();
  }
  log.info('Screenshot taken', selected.length, 'screen(s)');
  } finally { captureBusy = false; }
}

// ---------------------------------------------------------------- misc IPC
ipcMain.handle('get-state', () => { sendState(); });
ipcMain.handle('set-compact', (event, value) => {
  if (event.sender === win?.webContents && typeof value === 'boolean') setCompactMode(value);
});
ipcMain.handle('show-tracker-menu', event => {
  if (event.sender === win?.webContents) Menu.buildFromTemplate(trackerMenuItems()).popup({window:win});
});
ipcMain.handle('refresh', async () => { await loadReferenceData(); await refreshToday(); sendState(); });
ipcMain.handle('open-dashboard', () => openDashboard());
ipcMain.handle('open-screen-permission', () => {
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
});
ipcMain.handle('set-auto-launch', (_e, on) => { state.autoLaunch = !!on; applyAutoLaunch(); persist(); sendState(); });
ipcMain.handle('quit', () => quitApp());
ipcMain.on('dashboard-bridge', e => {
  e.returnValue = { supabaseUrl: config.supabaseUrl, supabaseAnonKey: config.supabaseAnonKey };
});

function openDashboard() {
  shell.openExternal('https://tracker.gatpsolutions.com/').catch(()=>{state.error='Could not open the dashboard.';sendState();});
}

function trackerMenuItems() {
  return [
    { label: 'My timesheet / dashboard', enabled: !!state.user, click: openDashboard },
    { label: 'Open at login', type:'checkbox', checked:state.autoLaunch, click:item=>{state.autoLaunch=item.checked;applyAutoLaunch();persist();updateTray();sendState();} },
    { label: 'Tracking information', click: showTrackingInformation },
    { type:'separator' },
    { label: 'Sign out', enabled: !!state.user, click: () => signOutDesktop().catch(e=>log.error('Sign out failed',e)) },
    { label: 'Quit', click: () => quitApp() },
  ];
}

function showTrackingInformation() {
  const s=state.settings;
  const screenshotText=s.screenshots_enabled ? `Screenshots: up to ${s.screenshot_frequency} random capture times every 10 minutes, never while idle or locked.` : 'Automatic screenshots are disabled by your administrator.';
  dialog.showMessageBox(win,{
    type:'info',message:'How GATP Time Tracker records activity',
    detail:`Records only while your timer is running. Keyboard/mouse activity is measured without recording typed content. ${screenshotText}
Application usage: ${s.app_usage_enabled?'enabled':'disabled'}. Supported website domains: ${s.website_usage_enabled&&s.app_usage_enabled?'enabled':'disabled'}.
Version ${app.getVersion()}`,
    buttons:['OK'],
  }).catch(()=>{});
}

function applyAutoLaunch() {
  if (!app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: state.autoLaunch, args: ['--hidden'] });
}

async function quitApp() {
  if (state.running) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Stop timer and quit', 'Cancel'], defaultId: 0, cancelId: 1,
      message: 'Your timer is running.', detail: 'Quitting will stop it.',
    });
    if (response !== 0) return;
    await stopTimer();
  }
  await Promise.race([outbox.flush(), new Promise(r => setTimeout(r, 4000))]);
  quitting = true;
  app.quit();
}

// ---------------------------------------------------------------- start up
// macOS delivers registered URLs via open-url; Windows uses a second instance
// and command-line arguments. Do not exchange any code unless this instance
// started a matching PKCE sign-in.
function handleDesktopLink(raw) {
  const launch=parseLaunchLink(raw);
  if(launch){
    if(!appReadyForAuth){pendingLaunchEmail=launch.email;return;}
    showWindow();
    if(state.user){
      if(state.user.email.toLowerCase()!==launch.email){
        dialog.showMessageBox(win,{type:'info',message:'A different GATP account is signed in.',detail:'Sign out in the desktop tracker, then open it again using the correct work account.'}).catch(()=>{});
      }
      return;
    }
    startGoogleSignIn(launch.email,false).catch(()=>{});
  } else if(parseGoogleCallback(raw)) handleGoogleCallback(raw).catch(()=>{});
}
app.on('open-url',(event,url)=>{event.preventDefault();handleDesktopLink(url);});
app.on('second-instance',(_event,argv)=>{
  showWindow();
  for(const arg of argv)handleDesktopLink(arg);
});
for(const arg of process.argv){const launch=parseLaunchLink(arg);if(launch)pendingLaunchEmail=launch.email;}

app.on('activate', showWindow);
app.on('before-quit', () => { clearGooglePending(); quitting = true; if (state.running) stopTimer(); });
app.on('window-all-closed', e => e.preventDefault());

app.whenReady().then(async () => {
  if (process.defaultApp) app.setAsDefaultProtocolClient(AUTH_PROTOCOL,process.execPath,[path.resolve(process.argv[1])]);
  else app.setAsDefaultProtocolClient(AUTH_PROTOCOL);
  createWindow();
  createTray();
  applyAutoLaunch();
  powerMonitor.on('lock-screen', () => { state.locked = true; if (state.running) stopTimer(); });
  powerMonitor.on('unlock-screen', () => { state.locked = false; });
  powerMonitor.on('suspend', () => { if (state.running) stopTimer(); });
  powerMonitor.on('shutdown', () => { if (state.running) stopTimer(); });

  if (supabase) {
    try {
      const { data } = await supabase.auth.getSession();
      if (data?.session?.user) {const result=await finishLogin(data.session.user);if(result.error)setAuthMessage(result.error);}
    } catch (e) { log.error('Session restore failed', e); }
    supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') { if (state.running) stopTimer(); state.user = null; state.profile = null; state.settingsLoaded = false; state.lastShot = null; updateTray(); sendState(); }
      if (event === 'TOKEN_REFRESHED' && session) outbox.flush();
    });
  }

  appReadyForAuth=true;
  if(pendingLaunchEmail){
    const email=pendingLaunchEmail;pendingLaunchEmail=null;
    handleDesktopLink(AUTH_PROTOCOL+'://auth/start?email='+encodeURIComponent(email));
  } else if(supabase&&!state.user&&!process.argv.includes('--hidden')&&!saved.googleAutoStarted){
    // A visible first launch starts Google's official flow exactly once.
    // Cancellation is respected; later retries require the login button.
    saved.googleAutoStarted=true;persist();
    startGoogleSignIn(null,false).catch(()=>{});
  }
  setInterval(() => tick().catch(e => log.error('tick', e)), 1000);
  setInterval(() => outbox.flush(), 15000);
  setInterval(() => { if (state.user) { loadReferenceData().catch(e => log.error('Settings refresh failed', e.message)); refreshToday().catch(() => {}); } }, 15000);
  sendState();
  log.info('Started', app.getVersion(), process.platform);
});
