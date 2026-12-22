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

function manualFixture({entries=[],insertError=null,checkError=null,insertThrows=false,role='admin',taskRequired=false}={}) {
  const fields=new Map(),calls=[],notices=[],renders=[];
  const field=id=>{if(!fields.has(id))fields.set(id,{value:'',textContent:'',innerHTML:'',dataset:{},attrs:{},listeners:{},hidden:false,disabled:false,focused:false,setAttribute(k,v){this.attrs[k]=v;},removeAttribute(k){delete this.attrs[k];},addEventListener(k,fn){this.listeners[k]=fn;},focus(){this.focused=true;},scrollIntoView(){}});return fields.get(id);};
  const dialog={...field('dialog'),isConnected:false,querySelector:s=>field(s.slice(1)),showModal(){this.open=true;},close(){this.open=false;},remove(){this.isConnected=false;}};
  const day='2026-12-19';const setValues=()=>Object.entries({'m-p':'person','m-c':'1','m-t':'','m-d':day,'m-s':'09:00','m-e':'10:00','m-n':'Client meeting'}).forEach(([k,v])=>field(k).value=v);
  setValues();
  const sb={from(table){
    if(table==='time_entries')return {async insert(row){calls.push({insert:row});if(insertThrows)throw Error('connection lost');return {error:insertError};}};
    const filters={};const q={select(cols){filters.cols=cols;return this;},eq(k,v){filters[k]=v;return this;},lt(k,v){filters.lt=[k,v];return this;},gt(k,v){filters.gt=[k,v];return this;},order(){return this;},limit(){
      calls.push({check:{...filters}});
      const data=entries.filter(e=>e.user_id===filters.user_id&&e.started_at<filters.lt[1]&&e.effective_end>filters.gt[1]);
      return Promise.resolve({data,error:checkError});
    }};return q;
  }};
  const ctx={document:{createElement:tag=>tag==='dialog'?dialog:{setAttribute(){},remove(){}},body:{append(el){if(el===dialog)el.isConnected=true;else notices.push(el.textContent);}},querySelectorAll:()=>[],removeEventListener(){},getElementById:field},window:{supabase:{createClient(){}},GATP_CONFIG:{}},localStorage:{getItem:()=>null},sbMock:sb,profile,role,taskRequired,renders,Date,console,setTimeout:()=>0};
  const api=runInNewContext(source+'\n sb=sbMock;canAdmin=role==="admin";people=[profile];clients=[{id:1,name:"Example project",active:true}];settings={task_selection_enabled:taskRequired,work_notes_enabled:false};F.client="1";F.from="2026-12-21";F.to="2026-12-27";renderFilters=()=>renders.push("filters");renderTab=()=>renders.push("tab");globalThis.api={manualForm,manualRange,F};api;',ctx);
  api.manualForm('person');
  return {field,dialog,calls,notices,renders,api,setValues,submit:()=>field('manual-time-form').onsubmit({preventDefault(){}}),day};
}
test('manual form labels required fields and gives specific missing reason without submitting',async()=>{
  const f=manualFixture();
  assert.match(f.dialog.innerHTML,/Reason for adding time/);
  assert.match(f.dialog.innerHTML,/Required for the time correction history/);
  assert.match(f.dialog.innerHTML,/Time to add/);
  assert.equal(f.field('m-duration').textContent,'1h 00m');
  f.field('m-n').value='  ';
  await f.submit();
  assert.equal(f.field('m-n-error').textContent,'Enter a reason for adding time.');
  assert.equal(f.field('m-n').attrs['aria-invalid'],'true');
  assert.equal(f.field('m-n').focused,true);
  assert.equal(f.calls.length,0);
  assert.equal(f.dialog.isConnected,true);
});
test('manual form rejects missing employee, project and invalid time before querying',async()=>{
  const f=manualFixture({taskRequired:true});
  f.field('m-p').value='';f.field('m-c').value='';f.field('m-e').value='08:00';
  await f.submit();
  assert.match(f.field('m-p-error').textContent,/Select an employee/);
  assert.match(f.field('m-c-error').textContent,/Select a project/);
  assert.match(f.field('m-t-error').textContent,/Select a task/);
  assert.match(f.field('m-e-error').textContent,/End time must be later/);
  assert.equal(f.calls.length,0);
});
const rangeIso=(time)=>new Date('2026-12-19T'+time).toISOString();
test('overlap check includes every project for same employee, shows actual conflict and preserves form',async()=>{
  const entry={user_id:'person',started_at:rangeIso('09:15'),effective_end:rangeIso('09:45'),client_name:'Other project',is_running:false};
  const f=manualFixture({entries:[entry]});
  await f.submit();
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].check.user_id,'person');
  assert.equal(f.calls[0].check.client_id,undefined);
  assert.deepEqual(f.calls[0].check.lt,['started_at',rangeIso('10:00')]);
  assert.deepEqual(f.calls[0].check.gt,['effective_end',rangeIso('09:00')]);
  assert.match(f.field('m-alert').innerHTML,/Overlapping time/);
  assert.match(f.field('m-alert').innerHTML,/Other project/);
  assert.equal(f.dialog.isConnected,true);
  assert.equal(f.field('m-n').value,'Client meeting');
  assert.equal(f.field('m-save').disabled,false);
});
test('adjacent entries are allowed; confirmed manual save closes dialog, displays success and refreshes filters',async()=>{
  const entry={user_id:'person',started_at:rangeIso('08:00'),effective_end:rangeIso('09:00'),client_name:'Existing project'};
  const f=manualFixture({entries:[entry]});
  await f.submit();
  assert.equal(f.calls.length,2);
  const row=f.calls[1].insert;
  assert.equal(row.user_id,'person');assert.equal(row.client_id,1);
  assert.equal(row.source,'manual');assert.equal(row.correction_reason,'Client meeting');
  assert.equal(row.note,null);assert.equal(row.task_id,null);
  assert.equal(f.dialog.isConnected,false);
  assert.match(f.notices[0],/Time added successfully.*Example Person.*1h 00m.*0% activity/);
  assert.equal(f.api.F.from,f.day);assert.equal(f.api.F.to,f.day);
  assert.deepEqual(f.renders,['filters','tab']);
});
test('server overlap race and network errors preserve input and never report success',async()=>{
  const cases=[
    [{insertError:{code:'P0001',message:'This time overlaps an existing entry for this employee.'}},/Overlapping time/],
    [{checkError:{message:'offline'}},/Could not check overlapping time/],
    [{insertThrows:true},/Could not confirm save/],
    [{insertError:{code:'42501',message:'permission denied'}},/do not have permission/]
  ];
  for(const [opts,expected] of cases){
    const f=manualFixture(opts);await f.submit();
    assert.match(f.field('m-alert').innerHTML,expected);
    assert.equal(f.dialog.isConnected,true);
    assert.equal(f.field('m-n').value,'Client meeting');
    assert.equal(f.field('m-save').disabled,false);
    assert.equal(f.notices.length,0);
  }
});
test('manual save blocks concurrent submits and non-admin access',async()=>{
  const f=manualFixture();
  const first=f.submit(),second=f.submit();
  await Promise.all([first,second]);
  assert.equal(f.calls.filter(c=>c.insert).length,1);
  const member=manualFixture({role:'member'});
  assert.equal(member.dialog.isConnected,false);
});
