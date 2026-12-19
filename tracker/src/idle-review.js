// Pure helpers for the paused idle-time review. A kept interval is linked
// to the original tracker entry and has no measured activity/screenshots.
export const idleThresholdSeconds = minutes => 60 * (Number.isFinite(Number(minutes)) && Number(minutes) >= 1 ? Number(minutes) : 10);
export function idleStart(run, now, idleSeconds) {
  return Math.max(run.startedAt, now - Math.max(0, idleSeconds) * 1000);
}
export function makeIdleReview(run, now, idleSeconds, id) {
  return { id, parentId:run.id, owner:run.owner, since:idleStart(run,now,idleSeconds), returnedAt:null, cutoff:null,
    selection:{clientId:run.clientId,taskId:run.taskId,note:run.note||''} };
}
export function reviewEnd(review,now,idleSeconds) {
  const at=now-Math.max(0,idleSeconds)*1000;
  return Math.max(review.since,Math.min(at,review.cutoff??Infinity));
}
export function idleDecision(review,keep,action,now) {
  if (!review || !Number.isFinite(review.returnedAt) || !['stop','resume'].includes(action) || typeof keep!=='boolean') return null;
  const end=Math.min(now,review.returnedAt);
  return { row: keep && end>review.since ? {id:review.id,user_id:review.owner,idle_parent_id:review.parentId,source:'idle',
    started_at:new Date(review.since).toISOString(), ended_at:new Date(end).toISOString(),last_seen_at:new Date(end).toISOString()} : null,
    resume:action==='resume',selection:review.selection };
}
export const overlapSeconds=(start,end,from,to)=>Math.max(0,Math.round((Math.min(end,to)-Math.max(start,from))/1000));
export function localDayBounds(now=Date.now()) {
  const from=new Date(now); from.setHours(0,0,0,0);
  const to=new Date(from);to.setDate(to.getDate()+1);
  return [from.getTime(),to.getTime()];
}
