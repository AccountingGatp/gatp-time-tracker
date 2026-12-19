// Time is measured from entry intervals, not the number of screenshots.
// Manual additions and explicitly kept idle intervals are inactive (0%).
const ms=value=>value instanceof Date?value.getTime():typeof value==='number'?value:new Date(value).getTime();
const sec=(start,end)=>Math.max(0,Math.round((end-start)/1000));
export const inactive=e=>e.source==='manual'||e.source==='idle';
export function clipEntry(entry,from,to){
  const start=Math.max(ms(entry.started_at),ms(from)),end=Math.min(ms(entry.effective_end),ms(to));
  if(!(end>start))return null;
  return {...entry,range_start:start,range_end:end,seconds:sec(start,end),activity_pct:inactive(entry)?0:entry.activity_pct};
}
function nextBoundary(start,unit){
  const d=new Date(start);
  if(unit==='day'){d.setHours(0,0,0,0);d.setDate(d.getDate()+1);}
  else{d.setMinutes(0,0,0);d.setHours(d.getHours()+1);}
  return Math.max(start+1,d.getTime());
}
export function splitEntry(entry,from,to,unit='day'){
  const clipped=clipEntry(entry,from,to);
  if(!clipped)return [];
  const parts=[];
  for(let start=clipped.range_start;start<clipped.range_end;){
    const end=Math.min(clipped.range_end,nextBoundary(start,unit));
    parts.push({...clipped,range_start:start,range_end:end,seconds:sec(start,end)});
    start=end;
  }
  return parts;
}
export function weightedActivity(entries){
  const valid=entries.filter(e=>e.activity_pct!=null && e.seconds>0);
  const seconds=valid.reduce((n,e)=>n+e.seconds,0);
  return seconds?Math.round(valid.reduce((n,e)=>n+e.activity_pct*e.seconds,0)/seconds):null;
}
export function buildTimeline(entries,shots,slots,from,to){
  const periods=entries.map(e=>clipEntry(e,from,to)).filter(Boolean);
  const byId=new Map(periods.map(e=>[e.id,e]));
  const hours=new Map();
  // Keep each local hour as an absolute timestamp, not merely hour-of-day.
  const hourKey=t=>{const d=new Date(t);d.setMinutes(0,0,0);return d.getTime();};
  const hour=t=>{const k=hourKey(t);if(!hours.has(k))hours.set(k,{start:k,seconds:0,measured:0,active:0,items:[]});return hours.get(k);};
  for(const e of periods){
    for(const part of splitEntry(e,from,to,'hour')){
      const h=hour(part.range_start);h.seconds+=part.seconds;
      if(inactive(e)){h.measured+=part.seconds;h.items.push({type:'inactive',source:e.source,start:part.range_start,end:part.range_end,seconds:part.seconds,project:e.client_name||'No project',entryId:e.id});}
    }
  }
  // Clip each slot to the final accepted tracker interval. This excludes
  // previously reported provisional idle seconds after the tracker was closed.
  for(const s of slots){
    const e=byId.get(s.time_entry_id);
    if(!e||inactive(e))continue;
    const slot=ms(s.slot_start);
    const actualStart=Math.max(ms(e.started_at),slot);
    const actualEnd=Math.min(ms(e.effective_end),slot+600000,actualStart+Math.max(0,s.tracked_seconds)*1000);
    if(!(actualEnd>actualStart))continue;
    const tracked=sec(actualStart,actualEnd),active=Math.min(tracked,Math.max(0,s.active_seconds));
    const clipFrom=Math.max(actualStart,ms(from)),clipTo=Math.min(actualEnd,ms(to));
    for(let start=clipFrom;start<clipTo;){
      const end=Math.min(clipTo,nextBoundary(start,'hour')),duration=sec(start,end),h=hour(start);
      h.measured+=duration;h.active+=tracked?active*duration/tracked:0;start=end;
    }
  }
  const validShots=shots.filter(s=>{
    if(!s.time_entry_id)return true;
    const e=byId.get(s.time_entry_id);
    if(!e||inactive(e))return false;
    const taken=ms(s.taken_at);
    // A heartbeat can be behind a screenshot for a still-running session.
    return taken>=ms(e.started_at)&&(e.ended_at==null||taken<ms(e.effective_end));
  });
  for(const s of validShots){const t=ms(s.taken_at);hour(t).items.push({type:'screenshot',start:t,shot:s});}
  // If no image or inactive card exists, still show actual tracked hours.
  const groups=[...hours.values()].sort((a,b)=>a.start-b.start).map(h=>({...h,activity:h.measured?Math.min(100,Math.round(100*h.active/h.measured)):null,items:h.items.sort((a,b)=>a.start-b.start)}));
  return {periods,groups,shots:validShots,totalSeconds:periods.reduce((n,e)=>n+e.seconds,0),activity:weightedActivity(periods)};
}
