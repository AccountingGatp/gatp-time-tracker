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
import { idleThresholdSeconds,makeIdleReview,reviewEnd,idleDecision,overlapSeconds,localDayBounds,inputReturned,missedIdleThreshold } from './idle-review.js';
import { selectProjectClock,creditProjectClock,projectClockSeconds } from './project-clock.js';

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
  settings: { screenshot_frequency: 0, screenshots_enabled: false, blur_screenshots: true, notify_screenshots: true, capture_all_monitors: true, app_usage_enabled: false, website_usage_enabled: false, idle_minutes: 10, task_selection_enabled: false, work_notes_enabled: false, company_name: 'GATP Solutions' },
  screenshotPlan: null, settingsLoaded: false, locked: false, suspended: false,
  clients: [],
  tasks: [],
  selection: saved.selection || { clientId: null, taskId: null, note: '' },
  projectClock: {clientId:null,dayStart:null,seconds:0},
  lastInputAt: null,
  running: null,              // { id, clientId, taskId, note, startedAt }
  slot: null,                 // current 10-minute block
  idleReview: null,            // paused interval, excluded until explicit keep
  resolvingIdle: false,
  lastShot: null,             // { id, path, file, thumb, takenAt, deleted }
  todayServerSeconds: 0,
  todayLocal: {},             // entry id -> {start,end} in this session
  todayDay: null,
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
    projectClock: state.projectClock,
    idleReview: state.idleReview,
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
let idleWin=null;

function syncWindowLayout() {
  if (!win || win.isDestroyed()) return;
  const signedIn = !!state.user;
  if (signedIn !== lastSignedIn) {
    compactMode = signedIn && !win.isMaximized();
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
  else if (!compactMode) {
    settingLayout = false;
    if (!win.isMaximized()) win.maximize();
    else sendState();
    return;
  }
  settingLayout = false;
  appliedLayout = '';
  syncWindowLayout();
  sendState();
}


function createWindow() {
  win = new BrowserWindow({
    width: 400, height: 450, useContentSize: true, minWidth: 310, minHeight: 245,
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
  // returns to the compact timer. Maximize opens the full workspace.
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
  if(state.idleReview?.returnedAt!=null)showIdleReview();
}

// Keep the review in its own small window, without resizing or focusing the
// underlying timer or losing the employee's selected project.
function showIdleReview() {
  if(!state.user||state.idleReview?.returnedAt==null||state.locked||state.suspended)return;
  if(idleWin&&!idleWin.isDestroyed()){
    if(idleWin.isMinimized())idleWin.restore();
    idleWin.show();idleWin.focus();return;
  }
  idleWin=new BrowserWindow({width:358,height:375,useContentSize:true,resizable:false,maximizable:false,minimizable:false,fullscreenable:false,alwaysOnTop:true,show:false,title:'Idle time review',backgroundColor:'#f6f7f9',icon:path.join(__dirname,'assets','icon.png'),webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false}});
  const popup=idleWin;
  popup.setMenuBarVisibility(false);
  popup.on('close',event=>{if(!quitting&&state.idleReview?.returnedAt!=null){event.preventDefault();popup.focus();}});
  popup.on('closed',()=>{if(idleWin===popup)idleWin=null;});
  popup.webContents.on('did-finish-load',()=>sendState());
  popup.once('ready-to-show',()=>{if(state.idleReview?.returnedAt!=null){popup.show();popup.focus();}});
  popup.loadFile(path.join(__dirname,'ui','index.html'),{query:{idle:'1'}}).catch(e=>log.error('Idle window failed',e));
}
function closeIdleWindow(){if(idleWin&&!idleWin.isDestroyed())idleWin.destroy();idleWin=null;}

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
  const label = r ? `Tracking: ${clientName(r.clientId)}${r.taskId?' — '+taskName(r.taskId):''}` : state.idleReview ? 'Timer paused — idle review' : 'Timer stopped';
  tray.setToolTip(`GATP Time Tracker\n${label}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label, enabled: false },
    { type: 'separator' },
    state.idleReview ? { label:'Review idle time',click:()=>state.idleReview?.returnedAt!=null?showIdleReview():showWindow() } : r ? { label: 'Stop timer', click: () => stopTimer() }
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
  const [dayFrom,dayTo]=localDayBounds(now);
  const localSec=Object.entries(state.todayLocal).reduce((a,[id,v])=>a+(r&&id===r.id?0:overlapSeconds(v.start,v.end,dayFrom,dayTo)),0);
  const review=state.idleReview;
  const payload = {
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
    projectSeconds: projectClockSeconds(state.projectClock,r,now),
    todaySeconds: (state.todayDay===dayFrom?state.todayServerSeconds:0)+localSec+(r?overlapSeconds(r.startedAt,now,dayFrom,dayTo):0),
    slotActivity: state.slot && state.slot.tracked > 0 ? Math.round(100 * state.slot.active / state.slot.tracked) : null,
    idleReview: review && { id:review.id, seconds:Math.max(0,Math.round((Math.min(review.returnedAt??now,review.cutoff??now)-review.since)/1000)), ready:review.returnedAt!=null, project:clientName(review.selection.clientId) },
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
  };
  win.webContents.send('state',payload);
  if(idleWin&&!idleWin.isDestroyed())idleWin.webContents.send('state',payload);
  if(!state.idleReview?.returnedAt)closeIdleWindow();
}

// ---------------------------------------------------------------- sign in
async function afterSignIn(user) {
  Object.assign(saved, readJson(stateFile, {}));
  if(saved.owner!==user.id)state.selection={clientId:null,taskId:null,note:''};
  state.user = { id: user.id, email: user.email };
  state.profile = null; state.settingsLoaded = false;
  state.screenshotPlan = saved.owner === user.id && saved.screenshotPlan?.start === blockStart(Date.now()) ? saved.screenshotPlan : null;
  state.lastShot = saved.owner === user.id ? (saved.lastShot || null) : null;
  state.todayLocal = {}; state.todayServerSeconds = 0; state.todayDay=null;
  state.projectClock=selectProjectClock(saved.owner===user.id?saved.projectClock:null,state.selection.clientId,Date.now());
  state.lastInputAt=null;
  state.idleReview = saved.owner===user.id && saved.idleReview?.owner===user.id ? saved.idleReview : null;
  if(state.idleReview?.returnedAt==null && state.idleReview) state.idleReview.cutoff=Math.min(state.idleReview.cutoff??Infinity,Math.max(state.idleReview.since,saved.lastTickAt||state.idleReview.since));
  state.error = null;
  await loadReferenceData();
  if (state.profile?.active !== true) { sendState(); return; }
  recoverUnfinished();
  if(state.idleReview?.returnedAt!=null&&!state.idleReview?.choice)showIdleReview();
  if(state.idleReview?.choice) await resolveIdle({...state.idleReview.choice,action:'stop'},true);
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
    state.running=null;state.slot=null;state.idleReview=null;persist();updateTray();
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
    if (state.running || state.idleReview) { state.running=null;state.slot=null;state.idleReview=null;persist();updateTray(); }
    if (dashWin && !dashWin.isDestroyed()) dashWin.destroy();
    state.settingsLoaded=false;state.settings.screenshots_enabled=false;sendState();
  } else if (state.settingsLoaded) state.error = null;
}

async function refreshToday() {
  if (!state.user) return;
  const owner=state.user.id;
  const [from,to]=localDayBounds();
  const {data,error}=await supabase.from('v_time_entries')
    .select('id,started_at,effective_end,ended_at').eq('user_id',owner).lt('started_at',iso(to)).gt('effective_end',iso(from));
  if(error||!data||state.user?.id!==owner)return;
  // Once a closed entry has synced, use the server value (including admin corrections).
  const pendingIds=new Set(outbox.items.filter(i=>i.owner===owner&&i.table==='time_entries').map(i=>i.id||i.row?.id));
  for(const e of data)if(e.ended_at&&!pendingIds.has(e.id)&&state.running?.id!==e.id)delete state.todayLocal[e.id];
  state.todayDay=from;
  state.todayServerSeconds=data.filter(e=>!(e.id in state.todayLocal)).reduce((a,e)=>a+overlapSeconds(new Date(e.started_at).getTime(),new Date(e.effective_end).getTime(),from,to),0);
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
  if(state.idleReview){showIdleReview();return;}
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
  if(state.idleReview)return {error:'Review the pending idle interval before starting a timer.'};
  const {clientId,taskId,note}=normalizeSelection(selection,state.settings);
  if (!state.user || state.locked || state.suspended || !clientId) return { error: 'Choose a project first.' };
  if (state.profile?.active !== true || !state.settingsLoaded) return { error: state.error || 'Connect to the server to verify your account and tracking settings.' };
  if (!validSelection({clientId,taskId,note},state.settings,state.clients,state.tasks)) return {error:state.settings.task_selection_enabled?'Select an active project and a valid task.':'Select an active project.'};
  if (state.running) await stopTimer();
  const now = Date.now();
  state.projectClock=selectProjectClock(state.projectClock,clientId,now);
  state.selection = { clientId, taskId, note: note || '' };
  state.running = { id: crypto.randomUUID(), clientId, taskId, note: note || '', startedAt: now, owner: state.user.id };
  state.todayLocal[state.running.id] = {start:now,end:now};
  state.lastTickAt = now;
  state.lastInputAt = now;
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
  state.todayLocal[r.id] = {start:r.startedAt,end};
  outbox.add({ type: 'update', table: 'time_entries', id: r.id, patch: { ended_at: iso(end), last_seen_at: iso(end) } }, `close:${r.id}`);
  state.projectClock=creditProjectClock(state.projectClock,r.clientId,r.startedAt,end,Date.now());
  state.running = null; state.slot = null;
  persist(); updateTray(); sendState();
  log.info('Timer stopped');
}

ipcMain.handle('start', (_e, sel) => startTimer(sel));
ipcMain.handle('stop', () => {if(state.idleReview){showIdleReview();return;}return stopTimer();});
ipcMain.handle('resolve-idle', (event, choice) => (event.sender===idleWin?.webContents||event.sender===win?.webContents) ? resolveIdle(choice) : {error:'Invalid request'});
ipcMain.handle('select', async (_e, sel) => {
  if(state.idleReview)return {error:'Review idle time first.'};
  state.selection = normalizeSelection({...state.selection,...sel},state.settings);
  persist();
  // A project switch closes the old entry and starts a new valid one. When
  // tasks are enabled and a new task is needed, wait for the user to start.
  const r=state.running;
  if(r&&(state.selection.clientId!==r.clientId || (state.settings.task_selection_enabled&&state.selection.taskId!==r.taskId))){
    if(validSelection(state.selection,state.settings,state.clients,state.tasks)) await startTimer(state.selection);
    else await stopTimer();
  }
  if(!state.running)state.projectClock=selectProjectClock(state.projectClock,state.selection.clientId,Date.now());
  persist();updateTray(); sendState();
});

// recover from a crash / forced shutdown while the timer was running
function recoverUnfinished() {
  if (!saved.running || !state.user || (saved.running.owner || saved.owner) !== state.user.id) return;
  const end = Math.max(saved.running.startedAt, state.idleReview?.parentId===saved.running.id ? state.idleReview.since : saved.lastTickAt || saved.running.startedAt);
  outbox.add({ type: 'update', table: 'time_entries', id: saved.running.id, patch: { ended_at: iso(end), last_seen_at: iso(end) } }, `close:${saved.running.id}`);
  log.info('Closed entry left open by previous session', saved.running.id);
  state.lastShot = saved.lastShot || null;
  state.projectClock=creditProjectClock(state.projectClock,saved.running.clientId,saved.running.startedAt,end,Date.now());
  saved.running = null;
  persist();
}

// ---------------------------------------------------------------- the 1-second loop
let tickCount = 0;
let windowBusy = false;

async function pauseForIdle(run,now,idleSeconds,reason='idle') {
  if(state.running!==run||state.idleReview)return;
  state.idleReview=makeIdleReview(run,now,idleSeconds,crypto.randomUUID());
  state.idleReview.lastInputAt=now-Math.max(0,idleSeconds)*1000;
  state.idleReview.reason=reason;
  const end=state.idleReview.since;
  // Close at the LAST input, not at the 10 minute threshold. Existing slots
  // are clipped to the closed entry by the reporting view.
  await stopTimer(end);
  persist(); updateTray(); sendState();
}

function capIdleReview(at=Date.now()) {
  const review=state.idleReview;
  if(review && review.returnedAt==null) {
    review.cutoff=Math.max(review.since,Math.min(at,review.cutoff??Infinity));
    persist();
  }
}
async function resolveIdle(choice={},recovering=false) {
  const review=state.idleReview;
  if(!review||state.resolvingIdle||review.owner!==state.user?.id||!state.profile?.active)return {error:'No pending idle review.'};
  const decidedAt=review.choice?.at??Date.now();
  const decision=idleDecision(review,choice.keep,choice.action,decidedAt);
  if(!decision)return {error:'Choose whether to retain or discard your idle time.'};
  state.resolvingIdle=true;
  try {
    // Persist the confirmed choice before queuing it. A crash cannot cause a
    // second prompt or double-count the same retained idle interval.
    if(!recovering){review.choice={keep:choice.keep,action:choice.action,at:decidedAt};persist();}
    if(decision.row){
      outbox.add({type:'insert',table:'time_entries',row:decision.row});
      const retainedEnd=Date.parse(decision.row.ended_at);
      state.todayLocal[decision.row.id]={start:review.since,end:retainedEnd};
      state.projectClock=creditProjectClock(state.projectClock,review.selection.clientId,review.since,retainedEnd,Date.now());
    }
    state.idleReview=null;
    closeIdleWindow();persist(); updateTray(); sendState();
    if(decision.resume){
      const result=await startTimer(decision.selection);
      if(result?.error){state.error='Idle choice saved. '+result.error;showWindow();sendState();return {error:state.error};}
    }
    return {ok:true};
  } finally {state.resolvingIdle=false;}
}

function markIdleReturned(at=Date.now(),idleSeconds=0) {
  const review=state.idleReview;
  if(!review||state.locked||state.suspended)return;
  if(review.returnedAt==null){
    review.returnedAt=reviewEnd(review,at,idleSeconds);
    persist();updateTray();
    log.info('Idle review ready',review.reason||'idle',Math.round((review.returnedAt-review.since)/1000));
  }
  showIdleReview();sendState();
}
function pauseForInterruption(reason,now=Date.now()) {
  const run=state.running;
  if(!run)return;
  // The timer is closed immediately for privacy on lock/sleep. Time since
  // the last input remains reviewable; no capture or activity while paused.
  const idleSeconds=Math.max(0,powerMonitor.getSystemIdleTime());
  return pauseForIdle(run,now,idleSeconds,reason);
}
async function tick() {
  const now=Date.now();
  const gap=now-state.lastTickAt;
  state.lastTickAt=now; tickCount++;
  // Rollover even while stopped or minimized. Do not close, restart or modify
  // the tracked database interval; the display clips elapsed time to today.
  if(state.user && state.projectClock.dayStart!==localDayBounds(now)[0]){
    state.projectClock=selectProjectClock(state.projectClock,state.running?.clientId??state.selection.clientId,now);
    // Running entries are persisted by the existing safe heartbeat/idle path.
    if(!state.running){persist();sendState();}
  }
  const idleSec=powerMonitor.getSystemIdleTime();
  const idleLimit=idleThresholdSeconds(state.settings.idle_minutes);
  const osIdleState=powerMonitor.getSystemIdleState(Math.round(idleLimit));
  if(osIdleState==='locked'&&!state.locked)state.locked=true;
  else if(state.locked&&osIdleState==='active'&&idleSec<=5){
    state.locked=false;
    if(state.idleReview)markIdleReturned(now,idleSec);
  }
  const inputAt=now-idleSec*1000;
  const previousInput=state.lastInputAt;
  if(state.suspended&&gap>120000&&osIdleState==='active'&&idleSec<=5)state.suspended=false;
  if(previousInput==null||inputAt>previousInput+1500||idleSec===0)state.lastInputAt=inputAt;
  const review=state.idleReview;
  if(review){
    if(!state.locked&&!state.suspended&&review.returnedAt==null&&inputReturned(review,now,idleSec)){
      markIdleReturned(now,idleSec);
    } else if(tickCount%60===0)persist();
    if(review.returnedAt!=null&&(!idleWin||idleWin.isDestroyed())&&!state.locked&&!state.suspended)showIdleReview();
    sendState();return;
  }
  const r=state.running;
  if(!r){if(tickCount%5===0)sendState();return;}
  if(state.locked||state.suspended){await pauseForInterruption(state.locked?'lock':'sleep',now);return;}
  if(gap>120000){
    const prior=Math.max(r.startedAt,Math.min(now-gap,previousInput??now-gap));
    await pauseForIdle(r,now,(now-prior)/1000,'interruption');
    if(idleSec<=5||inputAt>prior+1500)markIdleReturned(now,idleSec);
    return;
  }
  if(idleSec>=idleLimit&&now-r.startedAt>=idleLimit*1000){await pauseForIdle(r,now,idleSec);return;}
  if(missedIdleThreshold(previousInput,now,idleSec,idleLimit)&&now-r.startedAt>=idleLimit*1000){
    await pauseForIdle(r,now,(now-Math.max(r.startedAt,previousInput))/1000);
    markIdleReturned(now,idleSec);return;
  }
  if(now>=state.slot.end){flushSlot(true);newSlot(now);persist();}
  const s=state.slot;
  const secs=Math.max(0,Math.min(5,Math.round(gap/1000)));
  s.tracked=Math.min(600,Math.round((now-Math.max(r.startedAt,s.start))/1000));
  if(!state.locked){
    if(idleSec<1)s.active=Math.min(s.tracked,s.active+Math.min(1,secs));
    state.todayLocal[r.id]={start:r.startedAt,end:now};
    if(tickCount%5===0&&!windowBusy&&idleSec<5&&state.settings.app_usage_enabled)recordActiveWindow(5);
  }
  // One consumed point per random schedule; no catch-up.
  const due=state.screenshotPlan?.times||[];
  while(due.length&&due[0]<=now){
    const planned=due.shift();persist();
    if(now-planned<5000&&state.settings.screenshots_enabled&&!state.locked&&idleSec<idleLimit)
      takeScreenshot().catch(e=>log.error('Screenshot failed',e));
  }
  if(tickCount%60===0){
    outbox.add({type:'update',table:'time_entries',id:r.id,patch:{last_seen_at:iso(now)}},`hb:${r.id}`);
    flushSlot(false);persist();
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
    if (!w || !s || s !== recordingSlot || state.running !== recordingRun || !state.settings.app_usage_enabled || state.idleReview || state.locked) return;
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
  const canCapture = () => !!(r && s && userId && state.running === r && state.slot === s && state.user?.id === userId && state.settingsLoaded && state.settings.screenshots_enabled && !state.idleReview && !state.locked && !state.suspended && powerMonitor.getSystemIdleState(idleThresholdSeconds(state.settings.idle_minutes)) === 'active');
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
    new Notification({ title: 'Time tracker taken a screenshot', silent: true }).show();
  }
  log.info('Screenshot taken', selected.length, 'screen(s)');
  } finally { captureBusy = false; }
}

// ---------------------------------------------------------------- misc IPC
ipcMain.handle('get-state', () => { sendState(); });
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
  capIdleReview();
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
app.on('before-quit', () => { clearGooglePending(); capIdleReview(); quitting = true; if (state.running) stopTimer(); });
app.on('window-all-closed', e => e.preventDefault());

function registerPowerEvents() {
  powerMonitor.on('lock-screen', () => {state.locked=true;pauseForInterruption('lock')?.catch(e=>log.error('Lock pause',e));});
  powerMonitor.on('unlock-screen', () => {state.locked=false;if(state.idleReview)markIdleReturned();});
  powerMonitor.on('suspend', () => {state.suspended=true;pauseForInterruption('sleep')?.catch(e=>log.error('Sleep pause',e));});
  powerMonitor.on('resume', () => {state.suspended=false;if(state.idleReview&&!state.locked)markIdleReturned();});
  powerMonitor.on('shutdown', () => { capIdleReview(); if (state.running) stopTimer(); });
}

app.whenReady().then(async () => {
  if (process.defaultApp) app.setAsDefaultProtocolClient(AUTH_PROTOCOL,process.execPath,[path.resolve(process.argv[1])]);
  else app.setAsDefaultProtocolClient(AUTH_PROTOCOL);
  createWindow();
  createTray();
  applyAutoLaunch();
  registerPowerEvents();

  if (supabase) {
    try {
      const { data } = await supabase.auth.getSession();
      if (data?.session?.user) {const result=await finishLogin(data.session.user);if(result.error)setAuthMessage(result.error);}
    } catch (e) { log.error('Session restore failed', e); }
    supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') { if (state.running) stopTimer(); capIdleReview(); state.idleReview=null; state.user = null; state.profile = null; state.settingsLoaded = false; state.lastShot = null; updateTray(); sendState(); }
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
