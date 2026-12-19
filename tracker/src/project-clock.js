// Display clock for the current selected project. It is separate from the
// daily aggregate and from the individual database entries.
export function selectProjectClock(clock, clientId) {
  return {clientId:clientId??null,seconds:clock?.clientId===clientId ? Math.max(0,Number(clock.seconds)||0):0};
}
export function creditProjectClock(clock,clientId,start,end) {
  const selected=selectProjectClock(clock,clientId);
  return {...selected,seconds:selected.seconds+Math.max(0,Math.round((end-start)/1000))};
}
export function projectClockSeconds(clock,run,now) {
  if(!run)return Math.max(0,Number(clock?.seconds)||0);
  return selectProjectClock(clock,run.clientId).seconds+Math.max(0,Math.round((now-run.startedAt)/1000));
}
