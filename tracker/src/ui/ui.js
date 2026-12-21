const $ = id => document.getElementById(id);
let S = null;            // last state from the main process
let editingNote = false;
let displayedIdle = null;
let idleBusy = false;
const isIdleWindow=window.location?.search==='?idle=1';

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
  const changed = sel.dataset.sig !== sig;
  if (changed) {
    sel.innerHTML = `<option value="">${placeholder}</option>` + items.map(i => `<option value="${i.id}">${escapeHtml(i.name)}</option>`).join('');
    sel.dataset.sig = sig;
  }
  // Avoid re-selecting the value every second while a native dropdown is open.
  const selected = value == null ? '' : String(value);
  if (changed || sel.dataset.selected !== selected) {
    sel.value = selected;
    sel.dataset.selected = selected;
  }
}
const escapeHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function render(s) {
  S = s;
  if(isIdleWindow){ show(null);renderIdleReview(s.user?s.idleReview:null);return; }
  renderIdleReview(null);
  if (!s.configured) return show('setup');
  if (!s.user) {
    $('login-company').textContent = s.company || '';
    $('btn-signin').disabled=authBusy||!!s.authPending;
    $('btn-cancel-google').hidden=!s.authPending;
    if(s.authMessage || !authBusy)$('login-msg').textContent=s.authMessage || '';
    return show('login');
  }
  show('main');

  $('who').textContent = s.profile?.full_name || s.user.email;
  $('today').textContent = `Today ${fmtHM(s.todaySeconds)}`;
  $('avatar').textContent = (s.profile?.full_name || s.user.email).trim().slice(0,1).toUpperCase();
  $('day-label').textContent = new Date().toLocaleDateString([], {weekday:'long', day:'numeric', month:'long', year:'numeric'});
  $('day-total').textContent = fmt(s.todaySeconds);
  $('perm').hidden = !(s.needsScreenPermission && s.screenshotsEnabled);
  const err = s.error || (s.failedCount ? 'Some records need IT review (see tracker log).' : '');
  $('err').hidden = !err; $('err').textContent = err;

  const clientId = s.selection.clientId;
  const taskId = s.selection.taskId;
  fillSelect($('client'),s.clients,clientId,'Choose a project…');
  $('task-field').hidden=!s.taskSelectionEnabled;
  $('note-field').hidden=!s.workNotesEnabled;
  const tasks = s.tasks.filter(t => t.client_id == null || t.client_id === Number($('client').value));
  fillSelect($('task'), tasks, taskId, 'Choose a task…');
  if (!editingNote) $('note').value = s.running ? s.running.note : (s.selection.note || '');

  const r = s.running;
  const pending=s.idleReview;
  $('timer-card').classList.toggle('running', !!r);
  $('timer-card').classList.toggle('paused', !!pending);
  $('clock').textContent = fmt(s.projectSeconds ?? r?.seconds ?? 0);
  $('now-label').textContent = r
    ? `${nameOf(s.clients,r.clientId)}${r.taskId&&s.taskSelectionEnabled?' · '+nameOf(s.tasks,r.taskId):''}`
    : pending ? 'Paused · '+fmt(pending.seconds)+' idle' : (clientId ? nameOf(s.clients,clientId) : 'Choose a project');
  $('now-label').hidden=false;
  $('timer-status').textContent = pending ? 'Paused' : r ? 'Tracking' : 'Stopped';
  $('day-status').textContent = pending ? 'Paused for idle time' : r ? 'Tracking' : 'Stopped';
  $('capture-status').textContent = pending || !r ? 'Screenshots are not being captured.' : s.screenshotsEnabled ? 'Automatic screenshots enabled while active.' : 'Screenshots disabled by your administrator.';
  $('now-label').title=$('now-label').textContent;
  $('client').title=clientId?nameOf(s.clients,clientId):'Choose your project';
  const go = $('btn-go');
  go.textContent = r ? 'Stop' : pending ? (pending.ready?'Review idle time':'Paused') : 'Start';
  go.classList.toggle('stop', !!r);
  go.classList.toggle('paused', !!pending);
  go.disabled = (!!pending && !pending.ready) || (!r && (!s.canTrack || !($('client').value && (!s.taskSelectionEnabled || $('task').value))));
  $('client').disabled=!!pending; $('task').disabled=!!pending; $('note').disabled=!!pending;
  $('activity-row').hidden = !r;
  const pct = s.slotActivity ?? 0;
  $('activity-pct').textContent = s.slotActivity == null ? '–' : `${pct}%`;
  $('activity-bar').style.width = `${pct}%`;
  $('activity-bar').style.background = pct >= 50 ? 'var(--go)' : pct >= 20 ? '#e0a100' : 'var(--stop)';
}
const nameOf = (list, id) => list.find(x => x.id === id)?.name || '—';

function renderIdleReview(review) {
  const ready=!!review?.ready;
  $('idle-overlay').hidden=!ready;
  $('v-main').inert=ready;
  if(!ready){displayedIdle=null;return;}
  $('idle-duration').textContent=fmt(review.seconds);
  $('idle-project').textContent=review.project||'';
  if(displayedIdle!==review.id){
    displayedIdle=review.id;
    $('idle-discard').checked=true;$('idle-keep').checked=false;
    $('idle-error').hidden=true;
    $('idle-discard').focus?.();
  }
  $('idle-stop').disabled=idleBusy;
  $('idle-resume').disabled=idleBusy;
}

async function decideIdle(action) {
  if(idleBusy||!S?.idleReview?.ready)return;
  idleBusy=true;$('idle-stop').disabled=true;$('idle-resume').disabled=true;
  $('idle-error').hidden=true;
  try {
    const res=await window.tracker.resolveIdle({keep:$('idle-keep').checked===true,action});
    if(res?.error){
      if(S?.idleReview?.ready){$('idle-error').textContent=res.error;$('idle-error').hidden=false;}
      else alert(res.error);
    }
  }catch{ $('idle-error').textContent='Could not save your choice. Please try again.';$('idle-error').hidden=false; }
  finally{idleBusy=false;$('idle-stop').disabled=false;$('idle-resume').disabled=false;}
}
$('idle-stop').onclick=()=>decideIdle('stop');
$('idle-resume').onclick=()=>decideIdle('resume');


// ---- events
$('cfg-save').onclick = async () => { try { const r = await window.tracker.saveConfig({supabaseUrl: $('cfg-url').value, supabaseAnonKey: $('cfg-key').value}); $('cfg-error').textContent = r.error || ''; } catch { $('cfg-error').textContent = 'Enter a valid HTTPS project URL and public key.'; } };

let authBusy=false;
async function auth() {
  if(authBusy||S?.authPending)return;
  const msg=$('login-msg');
  authBusy=true;$('btn-signin').disabled=true;
  try {
    msg.textContent='Opening Google…';
    const res=await window.tracker.signInWithGoogle();
    if(res.error) msg.textContent=res.error;
  }catch{msg.textContent='Unable to connect. Please try again.';}
  finally{authBusy=false;$('btn-signin').disabled=!!S?.authPending;}
}
$('btn-signin').onclick=auth;
$('btn-cancel-google').onclick=async()=>{const res=await window.tracker.cancelGoogleSignIn();if(res.error)$('login-msg').textContent=res.error;};

$('btn-go').onclick = async () => {
  if (S.idleReview?.ready) return window.tracker.stop();
  if (S.running) return window.tracker.stop();
  const res = await window.tracker.start({ clientId: Number($('client').value), taskId: S.taskSelectionEnabled?Number($('task').value):null, note: S.workNotesEnabled?$('note').value.trim():'' });
  if (res?.error) alert(res.error);
};
$('client').onchange = () => {
  $('task').dataset.sig = '';
  const clientId = Number($('client').value) || null;
  const taskStillValid = S.taskSelectionEnabled && S.tasks.some(t => t.id === Number($('task').value) && (t.client_id == null || t.client_id === clientId));
  window.tracker.select({ clientId, taskId: taskStillValid ? Number($('task').value) : null });
};
$('task').onchange = () => window.tracker.select({ clientId: Number($('client').value) || null, taskId: S.taskSelectionEnabled?Number($('task').value)||null:null });
$('note').onfocus = () => { editingNote = true; };
$('note').onblur = () => { editingNote = false; window.tracker.select({ note: $('note').value.trim() }); };
$('btn-perm').onclick = () => window.tracker.openScreenPermission();
$('btn-dashboard').onclick = () => window.tracker.openDashboard();
$('btn-wide-menu').onclick = () => window.tracker.showTrackerMenu();
$('btn-menu').onclick = () => window.tracker.showTrackerMenu();

window.tracker.onState(render);
window.tracker.getState();
