// Display clock for the selected project, scoped to the same local calendar
// day as Today. It is separate from the daily aggregate and database entries.
import { localDayBounds, overlapSeconds } from './idle-review.js';

export function selectProjectClock(clock, clientId, now = Date.now()) {
  const [dayStart] = localDayBounds(now);
  // Old installers saved an undated clock. Its total cannot safely be assigned
  // to any specific date, so discard that display-only value during migration.
  const seconds = clock?.clientId === clientId && clock?.dayStart === dayStart
    ? Math.max(0, Number(clock.seconds) || 0) : 0;
  return { clientId: clientId ?? null, dayStart, seconds };
}

export function creditProjectClock(clock, clientId, start, end, now = Date.now()) {
  const selected = selectProjectClock(clock, clientId, now);
  const [from, to] = localDayBounds(now);
  return { ...selected, seconds: selected.seconds + overlapSeconds(start, end, from, to) };
}

export function projectClockSeconds(clock, run, now) {
  if (!run) return selectProjectClock(clock, clock?.clientId ?? null, now).seconds;
  const [from, to] = localDayBounds(now);
  return selectProjectClock(clock, run.clientId, now).seconds
    + overlapSeconds(run.startedAt, now, from, to);
}
