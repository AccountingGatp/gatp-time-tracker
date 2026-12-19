const $ = id => document.getElementById(id);
let S = null;            // last state from the main process
let editingNote = false;

const fmt = sec => {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};
const fmtHM = sec => { const m = Math.floor((sec || 0) / 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };

function show(view) {
  for (const v of ['setup', 'login', 'main']) $(`v-${v}`).hidden = v !== view;
}

function fillSelect(sel, items, value, placeholder) {
  const sig = JSON.stringify([items.map(i => [i.id, i.name]), placeholder]);
  if (sel.dataset.sig !== sig) {
    sel.innerHTML = `<option value="">${placeholder}</option>` + items.map(i => `<option value="${i.id}">${escapeHtml(i.name)}</option>`).join('');
    sel.dataset.sig = sig;
  }
  sel.value = value ?? '';
}
const escapeHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function render(s) {
  S = s;
  if (!s.configured) return show('setup');
  if (!s.user) {
    $('login-company').textContent = s.company || '';
    if(authMode==='google'){
      $('btn-signin').disabled=authBusy||!!s.authPending;
      $('btn-cancel-google').hidden=!s.authPending;
      $('btn-mode').disabled=authBusy||!!s.authPending;
      if(s.authMessage)$('login-msg').textContent=s.authMessage;
    }
    return show('login');
  }
  show('main');

  $('who').textContent = s.profile?.full_name || s.user.email;
  $('today').textContent = `Today ${fmtHM(s.todaySeconds)}`;
  $('sync').textContent = !s.online ? `Offline · ${s.pending} waiting` : s.pending > 0 ? `Syncing ${s.pending}` : 'Synced';
  $('sync').className = 'pill' + (s.online ? '' : ' off');
  $('perm').hidden = !(s.needsScreenPermission && s.screenshotsEnabled);
  const err = s.error || (s.failedCount ? 'Some records need IT review (see tracker log).' : '');
  $('err').hidden = !err; $('err').textContent = err;
  $('tracking-status').textContent = s.screenshotsEnabled ? `Automatic screenshots: ${s.screenshotFrequency}× / 10 min · only while tracking` : 'Automatic screenshots disabled';
  $('btn-dash').textContent = ['admin', 'manager'].includes(s.profile?.role) ? 'Team dashboard' : 'My timesheet';
  $('autolaunch').checked = s.autoLaunch;
  $('version').textContent = `v${s.version}`;

  const clientId = s.selection.clientId;
  const taskId = s.selection.taskId;
  fillSelect($('client'), s.clients, clientId, 'Choose a client…');
  const tasks = s.tasks.filter(t => t.client_id == null || t.client_id === Number($('client').value));
  fillSelect($('task'), tasks, taskId, 'Choose a task…');
  if (!editingNote) $('note').value = s.running ? s.running.note : (s.selection.note || '');

  const r = s.running;
  $('timer-card').classList.toggle('running', !!r);
  $('clock').textContent = fmt(r ? r.seconds : 0);
  $('now-label').textContent = r
    ? (s.idle != null ? `Idle for ${s.idle} min…`
       : !s.selection.taskId ? 'Choose a task to switch' : `${nameOf(s.clients, r.clientId)} · ${nameOf(s.tasks, r.taskId)}`)
    : 'Timer stopped';
  const go = $('btn-go');
  go.textContent = r ? 'Stop' : 'Start';
  go.classList.toggle('stop', !!r);
  go.disabled = !r && (!s.canTrack || !($('client').value && $('task').value));
  $('activity-row').hidden = !r;
  const pct = s.slotActivity ?? 0;
  $('activity-pct').textContent = s.slotActivity == null ? '–' : `${pct}%`;
  $('activity-bar').style.width = `${pct}%`;
  $('activity-bar').style.background = pct >= 50 ? 'var(--go)' : pct >= 20 ? '#e0a100' : 'var(--stop)';

  const shot = s.lastShot;
  $('shot').hidden = !shot;
  if (shot) {
    if (shot.thumb && $('shot-img').src !== shot.thumb) $('shot-img').src = shot.thumb;
    if (!shot.thumb) $('shot-img').removeAttribute('src');
    $('shot-time').textContent = shot.deleted ? 'Deleted' : new Date(shot.takenAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}
const nameOf = (list, id) => list.find(x => x.id === id)?.name || '—';

// ---- events
$('cfg-save').onclick = async () => { try { const r = await window.tracker.saveConfig({supabaseUrl: $('cfg-url').value, supabaseAnonKey: $('cfg-key').value}); $('cfg-error').textContent = r.error || ''; } catch { $('cfg-error').textContent = 'Enter a valid HTTPS project URL and public key.'; } };

let authMode='google',authBusy=false;
function setAuthMode(mode,message='') {
  authMode=mode;
  $('email-label').hidden=mode!=='password';
  $('password-label').hidden=mode!=='password';
  $('btn-cancel-google').hidden=true;
  $('btn-signin').textContent=mode==='google'?'Continue with Google':'Sign in';
  $('btn-mode').textContent=mode==='google'?'Sign in with existing password':'Continue with Google';
  $('login-msg').textContent=message;
  $('login-help').textContent=mode==='google'?'Continue with your GATP Google work account. Your employee account is created automatically the first time you sign in.':'Sign in with your existing account password.';
  if(mode!=='password')$('password').value='';
}
async function auth() {
  if(authBusy||S?.authPending)return;
  const msg=$('login-msg'),email=$('email').value.trim().toLowerCase();
  if(authMode==='password'&&!/^[^@\s]+@gatpsolutions\.com$/.test(email)){msg.textContent='Use your @gatpsolutions.com work email.';return;}
  if(authMode==='password'&&!$('password').value){msg.textContent='Enter your existing password.';return;}
  authBusy=true;$('btn-signin').disabled=$('btn-mode').disabled=true;
  try {
    msg.textContent=authMode==='google'?'Opening Google…':'Signing in…';
    const res=authMode==='google'?await window.tracker.signInWithGoogle():await window.tracker.signIn(email,$('password').value);
    if(res.error) msg.textContent=res.error;
    else if(authMode==='password')setAuthMode('google');
  }catch{msg.textContent='Unable to connect. Please try again.';}
  finally{authBusy=false;$('btn-signin').disabled=$('btn-mode').disabled=!!S?.authPending;}
}
$('btn-signin').onclick=auth;
$('btn-cancel-google').onclick=async()=>{const res=await window.tracker.cancelGoogleSignIn();if(res.error)$('login-msg').textContent=res.error;};
$('btn-mode').onclick=()=>setAuthMode(authMode==='google'?'password':'google');
for(const id of ['email','password'])$(id).onkeydown=e=>{if(e.key==='Enter')auth();};

$('btn-go').onclick = async () => {
  if (S.running) return window.tracker.stop();
  const res = await window.tracker.start({ clientId: Number($('client').value), taskId: Number($('task').value), note: $('note').value.trim() });
  if (res?.error) alert(res.error);
};
$('client').onchange = () => {
  $('task').dataset.sig = '';
  const clientId = Number($('client').value) || null;
  const taskStillValid = S.tasks.some(t => t.id === Number($('task').value) && (t.client_id == null || t.client_id === clientId));
  window.tracker.select({ clientId, taskId: taskStillValid ? Number($('task').value) : null });
};
$('task').onchange = () => window.tracker.select({ clientId: Number($('client').value) || null, taskId: Number($('task').value) || null });
$('note').onfocus = () => { editingNote = true; };
$('note').onblur = () => { editingNote = false; window.tracker.select({ note: $('note').value.trim() }); };
$('btn-dash').onclick = () => window.tracker.openDashboard();
$('btn-perm').onclick = () => window.tracker.openScreenPermission();
$('autolaunch').onchange = e => window.tracker.setAutoLaunch(e.target.checked);
$('btn-signout').onclick = () => { if (!S.running || confirm('Your timer is running. Stop it and sign out?')) window.tracker.signOut(); };

window.tracker.onState(render);
window.tracker.getState();
