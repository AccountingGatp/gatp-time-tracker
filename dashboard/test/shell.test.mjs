import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {clipEntry,splitEntry,buildTimeline,weightedActivity} from '../timeline.mjs';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const source=html.match(/<script type="module">([\s\S]+?)<\/script>/)[1]
  .replace(/^import .*$/m,'').replace(/\bboot\(\);\s*$/,'');
const profile={id:'person',full_name:'Example Person',email:'example@gatpsolutions.com',active:true};
function fixture(role) {
  const today=new Date();today.setHours(9,0,0,0);
  const end=new Date(+today+3600000);
  const item={id:'entry',user_id:'person',full_name:profile.full_name,email:profile.email,client_id:1,client_name:'Example project',started_at:today.toISOString(),effective_end:end.toISOString(),ended_at:end.toISOString(),activity_pct:65,source:'automatic'};
  const data={profiles:[{...profile,role}],clients:[{id:1,name:'Example project',active:true}],tasks:[],settings:[{company_name:'GATP',task_selection_enabled:false,work_notes_enabled:false,screenshot_keep_days:30,idle_minutes:10,screenshot_frequency:2}],v_time_entries:[item],screenshots:[],activity_slots:[]};
  const sb={from(table){let single=false;const query={then(resolve,reject){return Promise.resolve({data:single?data[table]?.[0]:data[table]||[],count:0}).then(resolve,reject);},maybeSingle(){single=true;return this;}};for(const k of ['select','eq','lt','gt','gte','is','order','range','not'])query[k]=()=>query;return query;},rpc:async()=>({data:[]})};
  const els=new Map();
  const element=id=>{if(!els.has(id))els.set(id,{innerHTML:'',dataset:{},classList:{remove(){},toggle(){return true;},contains(){return true;}},setAttribute(){},addEventListener(){},querySelector:selector=>element(selector.slice(1)),querySelectorAll:()=>[]});return els.get(id);};
  const ctx={document:{getElementById:id=>element(id)},window:{supabase:{createClient(){}},GATP_CONFIG:{}},localStorage:{getItem:()=>null},sbMock:sb,role,profile,clipEntry,splitEntry,buildTimeline,weightedActivity,console,Date};
  const api=runInNewContext(source+'\n sb=sbMock;me={...profile,role};isAdmin=["admin","manager"].includes(role);canAdmin=role==="admin"; globalThis.api={F,loadRefs,renderShell,renderTab}; api;',ctx);
  return {api,element};
}
test('dashboard shell renders every existing page for an admin, with actual totals', async()=>{
  const {api,element}=fixture('admin');
  await api.loadRefs();
  api.F.preset='today'; // default current week also includes the synthetic current-day entry
  for(const tab of ['timesheets','reports','screenshots','apps','team','clients','settings','downloads']){
    api.F.tab=tab;
    await api.renderShell();
    assert.match(element('app').innerHTML,/class="sidebar"/);
    assert.match(element('app').innerHTML,new RegExp('data-tab="'+tab+'" class="on"'));
    assert.doesNotMatch(element('main').innerHTML,/class="card msg"|Loading…/);
    if(tab==='timesheets')assert.match(element('main').innerHTML,/Total tracked time[\s\S]*?1:00[\s\S]*?65%/);
    if(tab==='downloads')assert.match(element('main').innerHTML,/releases\/latest\/download\/GATP-Time-Tracker-Windows-x64.exe/);
  }
});
test('employee and manager sidebars never show administrative routes',async()=>{
  for(const role of ['member','manager']){
    const {api,element}=fixture(role);await api.loadRefs();await api.renderShell();
    const shell=element('app').innerHTML;
    assert.doesNotMatch(shell,/data-tab="(?:team|clients|settings)"/);
    assert.match(shell,/data-tab="downloads"/);
    assert.equal(element('main').innerHTML.includes('id="add-manual"'),false);
  }
});

test('public login offers Google only, preserves work-account restriction and handles errors',async()=>{
  const els=new Map(),calls=[];
  const el=id=>{if(!els.has(id))els.set(id,{innerHTML:'',dataset:{},textContent:'',disabled:false});return els.get(id);};
  const ctx={document:{getElementById:el},window:{supabase:{createClient(){}},GATP_CONFIG:{supabaseUrl:'https://project.example',supabaseAnonKey:'public-key'}},location:{protocol:'https:',origin:'https://tracker.gatpsolutions.com'},localStorage:{getItem:()=>null},sbMock:{auth:{signInWithOAuth:async opts=>{calls.push(opts);return{error:{message:'Please retry'}};}}},console,Date};
  const api=runInNewContext(source+'\n sb=sbMock; globalThis.api={loginScreen,isGatpEmail}; api;',ctx);
  api.loginScreen('<img src=x>');
  const markup=el('app').innerHTML;
  assert.match(markup,/Continue with Google/);
  assert.match(markup,/@gatpsolutions\.com/);
  assert.match(markup,/&lt;img src=x&gt;/);
  assert.doesNotMatch(markup,/download|password|id="reset"/i);
  assert.equal(api.isGatpEmail('example@gatpsolutions.com'),true);
  assert.equal(api.isGatpEmail('example@gmail.com'),false);
  await el('go').onclick();
  assert.equal(calls.length,1);
  assert.equal(calls[0].provider,'google');
  assert.equal(calls[0].options.redirectTo,'https://tracker.gatpsolutions.com/');
  assert.equal(calls[0].options.queryParams.hd,'gatpsolutions.com');
  assert.equal(calls[0].options.queryParams.prompt,'select_account');
  assert.equal(el('m').dataset.state,'error');
  assert.equal(el('m').textContent,'Please retry');
  assert.equal(el('go').disabled,false);
});
