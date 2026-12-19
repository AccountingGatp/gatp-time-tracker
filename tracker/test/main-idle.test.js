// Exercise the actual Electron main-process functions, substituting only
// the operating system, window objects, clock and local/outbox interfaces.
// No real employee data, screenshots or network writes are used.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {tmpdir} from 'node:os';
import * as idle from '../src/idle-review.js';
import * as clock from '../src/project-clock.js';
import * as screenshot from '../src/screenshot-schedule.js';
import * as selection from '../src/tracking-selection.js';
import * as layout from '../src/window-layout.js';
import {fileURLToPath} from 'node:url';
import * as auth from '../src/google-auth.js';

function boot(t) {
  const dir=fs.mkdtempSync(path.join(tmpdir(),'gatp-main-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const initial=1700000000000; let now=initial,idleSec=0,os='active';
  class FakeDate extends Date {constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}}
  const powerMonitor=new EventEmitter();
  powerMonitor.getSystemIdleTime=()=>idleSec;
  powerMonitor.getSystemIdleState=()=>os;
  const windows=[],queued=[],handlers={};
  class Window extends EventEmitter {
    constructor(opts){super();this.opts=opts;this.dead=false;this.shown=false;this.webContents=new EventEmitter();this.webContents.send=(_event,payload)=>{this.lastPayload=payload;};windows.push(this);}
    isDestroyed(){return this.dead;} isMaximized(){return false;} isMinimized(){return false;}
    setContentSize(w,h){this.size=[w,h];} setMenuBarVisibility(){} loadFile(_p,opts){this.query=opts?.query;return Promise.resolve();}
    show(){this.shown=true;} focus() {this.focused=true;} destroy(){this.dead=true;this.emit('closed');}
  }
  class Queue {constructor(){this.items=[];this.pending=0;this.failedCount=0;}add(item){queued.push(item);this.items.push(item);}flush(){}}
  const app=new EventEmitter();Object.assign(app,{requestSingleInstanceLock:()=>true,getPath:()=>dir,isPackaged:true,getVersion:()=> 'test',whenReady:()=>({then(){}})});
  const ipcMain={handle:(name,fn)=>{handlers[name]=fn;},on(){}};
  const ctx={app,Window,BrowserWindow:Window,ipcMain,powerMonitor,process:{platform:'win32',argv:[],stdout:{write(){}}},Date:FakeDate,fs,path,crypto,Outbox:Queue,...idle,...clock,...screenshot,...selection,...layout,...auth,console,createClient:()=>null};
  const src=fs.readFileSync(new URL('../src/main.js',import.meta.url),'utf8')
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*/gm,'')
    .replace('const __dirname = path.dirname(fileURLToPath(import.meta.url));', 'const __dirname = app.getPath();');
  runInNewContext(src+'\n globalThis.api={state,startTimer,stopTimer,tick,resolveIdle,registerPowerEvents,createWindow,sendState};',ctx);
  const api=ctx.api;const st=api.state;
  Object.assign(st,{user:{id:'employee',email:'employee@gatpsolutions.com'},profile:{active:true},settingsLoaded:true,clients:[{id:1,name:'A',active:true},{id:2,name:'B',active:true}]});
  api.createWindow();api.registerPowerEvents();
  return {...api,initial,windows,queued,handlers,powerMonitor,
    async at(seconds,idleness,system='active'){now=initial+seconds*1000;idleSec=idleness;os=system;await api.tick();},
    set(seconds,idleness,system='active'){now=initial+seconds*1000;idleSec=idleness;os=system;},
    get popup(){return windows.findLast(w=>w.query?.idle==='1'&&!w.dead);},
    get displayed(){return windows[0].lastPayload;},
  };
}
test('actual main: idle review opens after delayed input, discard/resume continues project clock',async t=>{
  const h=boot(t);await h.startTimer({clientId:1});
  for(let sec=1;sec<=300;sec++)await h.at(sec,0);
  for(let sec=301;sec<=900;sec++)await h.at(sec,sec-300,'idle');
  assert.equal(h.state.running,null);assert.ok(h.state.idleReview);assert.equal(h.popup,undefined);
  assert.equal(h.displayed.projectSeconds,300);
  await h.at(912,7);
  assert.ok(h.popup);assert.equal(h.state.idleReview.returnedAt,h.initial+905000);
  assert.equal(h.popup.lastPayload.idleReview.ready,true);
  await h.resolveIdle({keep:false,action:'resume'});
  assert.equal(h.state.idleReview,null);assert.equal(h.popup,undefined);
  await h.at(922,0);
  assert.equal(h.displayed.projectSeconds,310);
  assert.equal(h.queued.filter(v=>v.row?.source==='idle').length,0);
  await h.handlers.select(null,{clientId:2});
  assert.equal(h.displayed.projectSeconds,0);
  assert.equal(h.displayed.todaySeconds,310);
});
test('actual main: lock, unlock, keep and resume; separate window and 0% idle row',async t=>{
  const h=boot(t);await h.startTimer({clientId:1});
  for(let sec=1;sec<=100;sec++)await h.at(sec,0);
  h.set(100,0,'locked');h.powerMonitor.emit('lock-screen');
  await h.at(101,1,'locked');assert.equal(h.state.running,null);
  assert.equal(h.popup,undefined);assert.equal(h.displayed.projectSeconds,100);
  h.set(800,0);h.powerMonitor.emit('unlock-screen');
  assert.ok(h.popup);assert.equal(h.state.idleReview.returnedAt,h.initial+800000);
  assert.equal(h.windows[0].size[0],356,'idle popup does not resize main tracker');
  await h.resolveIdle({keep:true,action:'resume'});
  const retained=h.queued.filter(v=>v.row?.source==='idle');
  assert.equal(retained.length,1);assert.equal(Date.parse(retained[0].row.ended_at)-Date.parse(retained[0].row.started_at),700000);
  await h.at(810,0);assert.equal(h.displayed.projectSeconds,810);
  assert.equal(h.displayed.todaySeconds,810);
  assert.equal(h.state.running.clientId,1);
});
test('actual main: suspend and wake requests explicit review, stop keeps accepted project clock',async t=>{
  const h=boot(t);await h.startTimer({clientId:1});for(let sec=1;sec<=10;sec++)await h.at(sec,0);
  h.set(10,0);h.powerMonitor.emit('suspend');await h.at(11,1);
  assert.equal(h.state.running,null);assert.equal(h.popup,undefined);
  h.set(1000,0);h.powerMonitor.emit('resume');
  assert.ok(h.popup);await h.resolveIdle({keep:false,action:'stop'});
  assert.equal(h.state.running,null);assert.equal(h.displayed.projectSeconds,10);
  h.set(1001,0);await h.startTimer({clientId:1});await h.at(1005,0);
  assert.equal(h.displayed.projectSeconds,14);
});
