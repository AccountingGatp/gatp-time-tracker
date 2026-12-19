import test from 'node:test';
import assert from 'node:assert/strict';
import {buildTimeline,clipEntry,splitEntry,weightedActivity} from '../timeline.mjs';
const day=new Date(2026,11,19),base=day.getTime(),to=new Date(2026,11,20);
const at=m=>new Date(base+m*60000).toISOString();
const entry=(id,source,start,end,pct)=>({id,source,started_at:at(start),ended_at:at(end),effective_end:at(end),activity_pct:pct,client_name:'Project'});
test('manual and kept idle time appear as zero activity with no fake screenshot',()=>{
 const entries=[entry('active','tracker',0,60,80),entry('manual','manual',60,75,null),entry('idle','idle',75,90,null)];
 const slots=Array.from({length:6},(_,i)=>({time_entry_id:'active',slot_start:at(i*10),tracked_seconds:600,active_seconds:480}));
 const shots=[{id:'a',time_entry_id:'active',taken_at:at(5)},{id:'discarded',time_entry_id:'active',taken_at:at(65)}];
 const t=buildTimeline(entries,shots,slots,day,to);
 assert.equal(t.totalSeconds,5400);assert.equal(t.activity,53);
 assert.equal(t.shots.length,1);
 assert.equal(t.groups[1].activity,0);
 assert.equal(t.groups[1].items.filter(i=>i.type==='inactive').length,2);
 assert.equal(t.groups[1].seconds,1800);
});
test('previously reported slots are clipped at last input and cannot inflate totals',()=>{
 const entries=[entry('active','tracker',0,12,100),entry('idle','idle',12,27,0)];
 const slots=[{time_entry_id:'active',slot_start:at(0),tracked_seconds:600,active_seconds:600},{time_entry_id:'active',slot_start:at(10),tracked_seconds:600,active_seconds:120},{time_entry_id:'active',slot_start:at(20),tracked_seconds:300,active_seconds:0}];
 const t=buildTimeline(entries,[],slots,day,to);
 assert.equal(t.totalSeconds,1620);
 assert.equal(t.groups[0].measured,1620);
 assert.equal(t.groups[0].active,720);
 assert.equal(t.activity,44);
});
test('overnight intervals clip and split at midnight',()=>{
 const e=entry('idle','idle',-10,15,0);
 const clipped=clipEntry(e,day,to);
 assert.equal(clipped.seconds,900);assert.equal(clipped.activity_pct,0);
 const parts=splitEntry(e,base-3600000,to);
 assert.deepEqual(parts.map(p=>p.seconds),[600,900]);
});
