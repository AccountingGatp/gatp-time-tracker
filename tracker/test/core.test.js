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
