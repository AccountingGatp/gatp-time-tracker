import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { blockStart, BLOCK_MS, planScreenshots, effectiveSettings } from '../src/screenshot-schedule.js';
import { Outbox } from '../src/outbox.js';
import { publicConfig } from '../../scripts/config.mjs';

const log = {error(){}};
const pause = () => new Promise(r => setImmediate(r));
const testDir = t => {const d=mkdtempSync(path.join(tmpdir(),'gatp-test-'));t.after(()=>rmSync(d,{recursive:true,force:true}));return d;};
async function idle(q) { for (let i=0;i<100 && q.busy;i++) await pause(); assert.equal(q.busy,false); }
test('aligned 10-minute blocks, disabled and 1x/2x/3x counts', () => {
  const start = blockStart(1700000000000);
  for (const n of [0,1,2,3]) {
    const shots = planScreenshots(start,n,start,()=>0.5);
    assert.equal(shots.length,n);
    for (const at of shots) assert.ok(at>start && at<start+BLOCK_MS);
    assert.equal(new Set(shots).size,n);
  }
});
test('late starts skip earlier scheduled points rather than catching up',()=>{
  assert.deepEqual(planScreenshots(0,3,450000,()=>0.5),[500000]);
  assert.deepEqual(planScreenshots(0,1,599999,()=>0.5),[]);
});
test('employee override inheritance and global master disable',()=>{
  const settings={screenshot_frequency:2,screenshots_enabled:true,blur_screenshots:true,notify_screenshots:true};
  assert.equal(effectiveSettings(settings,{screenshot_frequency:3,blur_screenshots:false}).screenshot_frequency,3);
  assert.equal(effectiveSettings(settings,{screenshot_frequency:0}).screenshots_enabled,false);
  assert.equal(effectiveSettings(settings,{screenshot_frequency:null}).screenshot_frequency,2);
  assert.equal(effectiveSettings({...settings,screenshots_enabled:false},{screenshot_frequency:3}).screenshot_frequency,0);
});
test('public configuration validates key type and HTTPS',()=>{
  const env={SUPABASE_URL:'https://example.supabase.co/',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_example'};
  assert.deepEqual(publicConfig(env),{supabaseUrl:'https://example.supabase.co',supabaseAnonKey:'sb_publishable_example'});
  for(const invalid of [{...env,SUPABASE_PUBLISHABLE_KEY:'sb_secret_no'},{...env,SUPABASE_URL:'http://example.com'},{...env,SUPABASE_URL:'https://example.com/path'},{}]) assert.throws(()=>publicConfig(invalid));
  const jwt = role => 'header.'+Buffer.from(JSON.stringify({role})).toString('base64url')+'.signature';
  assert.equal(publicConfig({SUPABASE_URL:env.SUPABASE_URL,SUPABASE_ANON_KEY:jwt('anon')}).supabaseAnonKey,jwt('anon'));
  assert.throws(()=>publicConfig({SUPABASE_URL:env.SUPABASE_URL,SUPABASE_ANON_KEY:jwt('service_role')}));
});
test('offline queue persists, retries and syncs in order',async t=>{
  let client=null, owner='employee1', sent=[];
  const dir=testDir(t);
  const q=new Outbox(dir,()=>client,log,()=>owner);
  q.add({type:'insert',table:'time_entries',row:{id:'id1',user_id:owner}});
  q.add({type:'insert',table:'screenshots',row:{id:'s1',user_id:owner}});
  assert.equal(JSON.parse(readFileSync(path.join(dir,'outbox.json'))).length,2);
  const restored=new Outbox(dir,()=>client,log,()=>owner);
  client={from:table=>({insert:async row=>{sent.push([table,row.id]);return {error:null};}})};
  await restored.flush();
  assert.deepEqual(sent,[['time_entries','id1'],['screenshots','s1']]);
  assert.equal(restored.pending,0);
});
test('a newer heartbeat is not lost while earlier write is in flight',async t=>{
  let finish; const sent=[];
  const client={from:()=>({update:patch=>({eq:()=>({select:()=>{sent.push(patch);return sent.length===1?new Promise(r=>{finish=r}):Promise.resolve({data:[{id:'e'}]});}})})})};
  const q=new Outbox(testDir(t),()=>client,log,()=> 'employee1');
  q.add({type:'update',table:'time_entries',id:'e',patch:{last_seen_at:1}},'hb');
  q.add({type:'update',table:'time_entries',id:'e',patch:{ended_at:2}},'hb');
  assert.equal(q.pending,2);
  finish({data:[{id:'e'}]});
  await idle(q);
  assert.deepEqual(sent,[{last_seen_at:1},{ended_at:2}]);assert.equal(q.pending,0);
});
test('queue cannot send records using a different employee session',async t=>{
  let owner='one', client=null; const sent=[];
  const q=new Outbox(testDir(t),()=>client,log,()=>owner);
  q.add({type:'insert',table:'time_entries',row:{id:'one',user_id:'one'}});
  owner='two';q.add({type:'insert',table:'time_entries',row:{id:'two',user_id:'two'}});
  client={from:()=>({insert:async row=>{sent.push(row.id);return {error:null};}})};
  await q.flush();assert.deepEqual(sent,['two']);
  owner='one';await q.flush();assert.deepEqual(sent,['two','one']);
});
test('temporary server error retains data and reports offline',async t=>{
  const q=new Outbox(testDir(t),()=>({from:()=>({insert:async()=>({error:{message:'network timeout'}})})}),log,()=> 'one');
  q.add({type:'insert',table:'time_entries',row:{id:'one'}});
  await idle(q);assert.equal(q.pending,1);assert.equal(q.online,false);
});
test('server-rejected updates remain available for IT review',async t=>{
  const q=new Outbox(testDir(t),()=>({from:()=>({update:()=>({eq:()=>({select:async()=>({data:[]})})})})}),log,()=> 'one');
  q.add({type:'update',table:'time_entries',id:'unknown',patch:{}});
  await idle(q);assert.equal(q.pending,0);assert.equal(q.failedCount,1);
});
test('screenshot waits for successful upload and metadata before clearing local bytes',async t=>{
  const {writeFileSync,existsSync}=await import('node:fs');
  const dir=testDir(t), file=path.join(dir,'shot.jpg');writeFileSync(file,'test bytes');
  let online=false, sent=[];
  const client={storage:{from:()=>({upload:async()=>{sent.push('upload');return online?{error:null}:{error:{message:'network timeout'}};}})},from:()=>({insert:async()=>{sent.push('metadata');return {error:null};}})};
  const q=new Outbox(dir,()=>client,log,()=> 'one');
  q.add({type:'screenshot',bucket:'screenshots',path:'one/test.jpg',file,row:{id:'s',user_id:'one',storage_path:'one/test.jpg'}});
  await idle(q);assert.equal(q.pending,1);assert.ok(existsSync(file));assert.deepEqual(sent,['upload']);
  online=true;await q.flush();assert.deepEqual(sent,['upload','upload','metadata']);assert.equal(q.pending,0);assert.ok(!existsSync(file));
});

test('screenshot retry uses create-only storage; an existing object is not overwritten',async t=>{
  const {writeFileSync,existsSync}=await import('node:fs');
  const dir=testDir(t),file=path.join(dir,'shot.jpg');writeFileSync(file,'original');
  let options, metadata=0;
  const client={storage:{from:()=>({upload:async(_path,_body,opts)=>{options=opts;return {error:{statusCode:'409',message:'The resource already exists'}};}})},from:()=>({insert:async()=>{metadata++;return {error:null};}})};
  const q=new Outbox(dir,()=>client,log,()=> 'one');
  q.add({type:'screenshot',bucket:'screenshots',path:'one/test.jpg',file,row:{id:'s',user_id:'one',storage_path:'one/test.jpg'}});
  await idle(q);assert.equal(options.upsert,false);assert.equal(metadata,1);assert.equal(q.pending,0);assert.equal(existsSync(file),false);
});

test('Google callback only accepts the registered PKCE route, a single code and no tokens',async()=>{
  const {AUTH_CALLBACK,parseGoogleCallback,isWorkEmail,isSupabaseAuthorizeUrl}=await import('../src/google-auth.js');
  assert.deepEqual(parseGoogleCallback(AUTH_CALLBACK+'?code=12345678-abcd-efab'),{code:'12345678-abcd-efab'});
  for(const bad of ['https://auth/callback?code=12345678','gatptime://evil/callback?code=12345678','gatptime://auth/wrong?code=12345678',AUTH_CALLBACK+'?code=12345678&code=87654321',AUTH_CALLBACK+'?code=12345678#access_token=foobar',AUTH_CALLBACK+'?access_token=x',AUTH_CALLBACK+'?code=1',AUTH_CALLBACK+'?code=12345678&refresh_token=foo'])assert.equal(parseGoogleCallback(bad),null);
  assert.ok(parseGoogleCallback(AUTH_CALLBACK+'#error=access_denied').error);
  assert.ok(isWorkEmail('Person@GATPSOLUTIONS.COM'));
  assert.equal(isWorkEmail('person@gatpsolutions.com.example.org'),false);
  assert.equal(isWorkEmail('person@gmail.com'),false);
  assert.ok(isSupabaseAuthorizeUrl('https://example.supabase.co/auth/v1/authorize?provider=google','https://example.supabase.co'));
  assert.equal(isSupabaseAuthorizeUrl('https://evil.example/auth/v1/authorize?provider=google','https://example.supabase.co'),false);
});

test('project-only mode strips stale task and note, permits an active project',async()=>{
  const {normalizeSelection,validSelection}=await import('../src/tracking-selection.js');
  const projects=[{id:5,active:true},{id:6,active:false}];
  const tasks=[{id:9,client_id:5,active:true},{id:10,client_id:6,active:true}];
  const input={clientId:'5',taskId:'9',note:'  Work  '};
  assert.deepEqual(normalizeSelection(input,{}),{clientId:5,taskId:null,note:''});
  assert.equal(validSelection({clientId:5},{},projects,tasks),true);
  assert.equal(validSelection({clientId:6},{},projects,tasks),false);
  assert.equal(validSelection({clientId:0},{},projects,tasks),false);
  assert.equal(validSelection({clientId:5},{task_selection_enabled:true},projects,tasks),false);
  assert.equal(validSelection({clientId:5,taskId:10},{task_selection_enabled:true},projects,tasks),false);
  assert.equal(validSelection(input,{task_selection_enabled:true},projects,tasks),true);
  assert.deepEqual(normalizeSelection(input,{work_notes_enabled:true}),{clientId:5,taskId:null,note:'Work'});
  assert.equal(normalizeSelection({note:'x'.repeat(500)},{work_notes_enabled:true}).note.length,200);
});

test('download-to-desktop launch only accepts a verified company email hint, never credentials',async()=>{
  const {parseLaunchLink,googleQuery}=await import('../src/google-auth.js');
  assert.deepEqual(parseLaunchLink('gatptime://auth/start?email=Person%40gatpsolutions.com'),{email:'person@gatpsolutions.com'});
  for(const invalid of ['https://auth/start?email=a%40gatpsolutions.com','gatptime://evil/start?email=a%40gatpsolutions.com','gatptime://auth/start?email=a%40gmail.com','gatptime://auth/start?email=a%40gatpsolutions.com&access_token=x','gatptime://auth/start?email=a%40gatpsolutions.com#x','gatptime://auth/start?email=a%40gatpsolutions.com&email=b%40gatpsolutions.com'])assert.equal(parseLaunchLink(invalid),null);
  assert.deepEqual(googleQuery('a@gatpsolutions.com'),{hd:'gatpsolutions.com',login_hint:'a@gatpsolutions.com'});
  assert.deepEqual(googleQuery(null,true),{hd:'gatpsolutions.com',prompt:'select_account'});
  assert.deepEqual(googleQuery(null),{hd:'gatpsolutions.com'});
});

test('restored sizing accommodates project and optional fields', async()=>{
  const {trackerWindowLayout:layout}=await import('../src/window-layout.js');
  assert.deepEqual(layout({compact:true}),{compact:false,width:400,height:450});
  assert.deepEqual(layout({signedIn:true,compact:true,taskSelection:true,workNotes:true}),{compact:true,width:356,height:360});
  assert.deepEqual(layout({signedIn:true}),{compact:false,width:356,height:258});
  assert.equal(layout({signedIn:true,taskSelection:true,workNotes:true}).height,360);
});

test('desktop renderer retains project selection in both layouts and uses a single set of controls',async()=>{
  const {readFileSync}=await import('node:fs');
  const {runInNewContext}=await import('node:vm');
  const html=readFileSync(new URL('../src/ui/index.html', import.meta.url),'utf8');
  const js=readFileSync(new URL('../src/ui/ui.js', import.meta.url),'utf8');
  const elements = {};
  const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(new Set(ids).size,ids.length,'element IDs must be unique');
  for (const id of ids) elements[id]={hidden:false,value:'',dataset:{},style:{},classList:{toggle(){}},setAttribute(){},textContent:'',innerHTML:''};
  let render, dashboardOpened=false, menuOpened=false, calls=[];
  const tracker={onState:fn=>render=fn,getState(){},openDashboard:()=>{dashboardOpened=true;},showTrackerMenu:()=>{menuOpened=true;},start:p=>{calls.push(p);return {};}};
  runInNewContext(js,{document:{getElementById:id=>{assert.ok(elements[id],`Missing element: ${id}`);return elements[id];}},window:{tracker},alert(){},console});
  assert.ok(!elements['project-search']&&!elements['sync']&&!elements['tracking-status']&&!elements['version']&&!elements['btn-signout']);
  const state={configured:true,user:{email:'employee@gatpsolutions.com'},profile:{full_name:'Employee'},clients:[{id:1,name:'Project A'},{id:2,name:'Project B'}],tasks:[{id:9,name:'Task A',client_id:1}],selection:{clientId:1,taskId:null,note:''},todaySeconds:60,taskSelectionEnabled:false,workNotesEnabled:false,canTrack:true,slotActivity:84,running:{seconds:65,clientId:1}};
  render({...state,compact:true});
  assert.equal(elements['entry-fields'].hidden,false);
  assert.equal(elements['btn-menu'].hidden,false);
  assert.equal(elements['clock'].textContent,'0:01:05');
  assert.equal(elements['now-label'].textContent,'Project A');
  assert.equal(elements['btn-go'].textContent,'Stop');
  assert.equal(elements['activity-pct'].textContent,'84%');
  assert.ok(!elements['btn-layout']);
  await elements['btn-dashboard'].onclick();assert.equal(dashboardOpened,true);
  assert.equal(elements['timer-status'].textContent,'Tracking');
  render({...state,compact:false});
  assert.equal(elements['entry-fields'].hidden,false);
  assert.equal(elements['btn-menu'].hidden,false);
  assert.equal(elements['task-field'].hidden,true);
  assert.equal(elements['note-field'].hidden,true);
  assert.match(elements.client.innerHTML,/Project A/);assert.match(elements.client.innerHTML,/Project B/);
  await elements['btn-menu'].onclick();assert.equal(menuOpened,true);
  render({...state,running:null,projectSeconds:1200,compact:false});
  assert.equal(elements['clock'].textContent,'0:20:00');
  render({...state,running:{...state.running,seconds:3},projectSeconds:1203,compact:false});
  assert.equal(elements['clock'].textContent,'0:20:03');
  render({...state,running:null,projectSeconds:0,compact:false});
  await elements['btn-go'].onclick();
  assert.equal(calls[0].clientId,1);assert.equal(calls[0].taskId,null);
  render({...state,selection:{clientId:1,taskId:9,note:'note'},taskSelectionEnabled:true,workNotesEnabled:true,compact:false});
  assert.equal(elements['entry-fields'].hidden,false);assert.equal(elements['task-field'].hidden,false);assert.equal(elements['note-field'].hidden,false);
  render({...state,user:null});assert.equal(elements['v-login'].hidden,false);assert.equal(elements['v-main'].hidden,true);
});

test('idle review backdates pause to last input and excludes decision delay',async()=>{
  const {idleThresholdSeconds,makeIdleReview,reviewEnd,idleDecision}=await import('../src/idle-review.js');
  assert.equal(idleThresholdSeconds(10),600);
  const run={id:'parent',owner:'employee',startedAt:1000,clientId:5,taskId:null};
  const review=makeIdleReview(run,701000,600,'idle-id');
  assert.equal(review.since,101000);
  assert.equal(review.returnedAt,null);
  assert.equal(idleDecision(review,true,'resume',1001000),null);
  review.returnedAt=reviewEnd(review,1001000,1);
  assert.equal(review.returnedAt,1000000);
  for(const action of ['stop','resume']){
    const discarded=idleDecision(review,false,action,1060000);
    assert.equal(discarded.row,null);
    assert.equal(discarded.resume,action==='resume');
    const kept=idleDecision(review,true,action,1060000);
    assert.equal(kept.resume,action==='resume');
    assert.equal(kept.row.source,'idle');
    assert.equal(kept.row.idle_parent_id,'parent');
    assert.equal(new Date(kept.row.started_at).getTime(),101000);
    assert.equal(new Date(kept.row.ended_at).getTime(),1000000);
    assert.equal(kept.selection.clientId,5);
  }
  review.cutoff=850000;
  assert.equal(reviewEnd(review,1001000,1),850000);
});

test('idle interval crossing midnight contributes only the part in the selected day',async()=>{
  const {overlapSeconds,localDayBounds}=await import('../src/idle-review.js');
  const [start,end]=localDayBounds(new Date(2026,11,19,12).getTime());
  assert.equal(overlapSeconds(start-600000,start+300000,start,end),300);
  assert.equal(overlapSeconds(end-600000,end+300000,start,end),600);
});

test('idle review renderer requires radio choice and both stop/resume use selected value',async()=>{
  const {readFileSync}=await import('node:fs');
  const {runInNewContext}=await import('node:vm');
  const html=readFileSync(new URL('../src/ui/index.html',import.meta.url),'utf8'),js=readFileSync(new URL('../src/ui/ui.js',import.meta.url),'utf8');
  const elements=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],{hidden:false,value:'',dataset:{},style:{},classList:{toggle(){}},setAttribute(){},focus(){},textContent:'',innerHTML:''}]));
  let render;const choices=[];
  const tracker={onState:fn=>render=fn,getState(){},resolveIdle:async choice=>{choices.push(choice);return {ok:true};}};
  runInNewContext(js,{document:{getElementById:id=>elements[id]},window:{tracker,location:{search:'?idle=1'}},alert(){},console});
  const state={configured:true,user:{email:'employee@gatpsolutions.com'},profile:{full_name:'Employee'},clients:[{id:1,name:'Project A'}],tasks:[],selection:{clientId:1},todaySeconds:1800,canTrack:true,running:null};
  render({...state,idleReview:{id:'idle1',seconds:600,ready:false,project:'Project A'}});
  assert.equal(elements['idle-overlay'].hidden,true);assert.equal(elements['v-main'].hidden,true);
  render({...state,idleReview:{id:'idle1',seconds:1200,ready:true,project:'Project A'}});
  assert.equal(elements['idle-overlay'].hidden,false);assert.equal(elements['idle-discard'].checked,true);
  assert.equal(elements['idle-duration'].textContent,'0:20:00');
  await elements['idle-stop'].onclick();
  assert.equal(choices[0].keep,false);assert.equal(choices[0].action,'stop');
  elements['idle-keep'].checked=true;elements['idle-discard'].checked=false;
  render({...state,idleReview:{id:'idle1',seconds:1200,ready:true,project:'Project A'}});
  assert.equal(elements['idle-keep'].checked,true,'periodic state refresh must not reset radio selection');
  await elements['idle-resume'].onclick();
  assert.equal(choices[1].keep,true);assert.equal(choices[1].action,'resume');
  render({...state,idleReview:null});assert.equal(elements['idle-overlay'].hidden,true);
});

test('project clock accumulates active/kept intervals within the same project and date, resets on project change',async()=>{
  const {selectProjectClock:choose,creditProjectClock:credit,projectClockSeconds:elapsed}=await import('../src/project-clock.js');
  const start=new Date(2026,11,19,12).getTime();
  const at=secs=>start+secs*1000;
  let clock=choose(null,1,at(0));
  clock=credit(clock,1,at(0),at(600),at(600));
  assert.equal(elapsed(clock,null,at(600)),600);
  // Resume after discarding idle: no idle credit. Same project accumulates.
  assert.equal(elapsed(clock,{clientId:1,startedAt:at(1200)},at(1230)),630);
  // Keep idle: explicit credit; no counting decision time.
  clock=credit(clock,1,at(600),at(1200),at(1200));
  assert.equal(elapsed(clock,{clientId:1,startedAt:at(1230)},at(1260)),1230);
  clock=credit(clock,1,at(1230),at(1260),at(1260));
  assert.equal(choose(clock,1,at(1260)).seconds,1230);
  assert.equal(choose(clock,2,at(1260)).seconds,0);
  assert.equal(elapsed(choose(clock,2,at(1260)),{clientId:2,startedAt:at(1260)},at(1261)),1);
  assert.equal(choose(choose(clock,2,at(1260)),1,at(1260)).seconds,0);
});

test('project clock restores only current-day persisted time; legacy undated values reset safely',async()=>{
  const {selectProjectClock:choose,creditProjectClock:credit,projectClockSeconds:elapsed}=await import('../src/project-clock.js');
  const midnight=new Date(2026,11,21).getTime();
  const prior=credit(null,1,midnight-7200000,midnight-3600000,midnight-3600000);
  const saved=JSON.parse(JSON.stringify(prior));
  assert.equal(choose(saved,1,midnight-1000).seconds,3600);
  assert.equal(elapsed(saved,null,midnight-1000),3600);
  assert.equal(choose(saved,1,midnight).seconds,0);
  assert.equal(elapsed(saved,null,midnight),0);
  assert.equal(choose({clientId:1,seconds:8628},1,midnight).seconds,0);
  assert.equal(credit(saved,1,midnight-7200000,midnight-3600000,midnight+5000).seconds,0);
  const running={clientId:1,startedAt:midnight-10000};
  assert.equal(elapsed(saved,running,midnight),0);
  assert.equal(elapsed(saved,running,midnight+15000),15);
  assert.equal(credit(saved,1,running.startedAt,midnight+20000,midnight+20000).seconds,20);
});

test('idle-return detection works after a delayed poll and does not react to idle rounding',async()=>{
  const {makeIdleReview,inputReturned,missedIdleThreshold}=await import('../src/idle-review.js');
  const run={id:'parent',owner:'employee',startedAt:1000,clientId:1};
  const review=makeIdleReview(run,701000,600,'review');
  review.lastInputAt=101000;
  assert.equal(inputReturned(review,702700,601),false);
  assert.equal(inputReturned(review,802000,701),false);
  assert.equal(inputReturned(review,900000,9),true);
  assert.equal(inputReturned(review,801000,0),true);
  assert.equal(missedIdleThreshold(101000,701000,0,600),true);
  assert.equal(missedIdleThreshold(101000,700000,0,600),false);
  assert.equal(missedIdleThreshold(101000,800000,699,600),false);
});
