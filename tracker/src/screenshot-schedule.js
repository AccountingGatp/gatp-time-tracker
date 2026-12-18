export const BLOCK_MS = 10 * 60 * 1000;
export const blockStart = ms => Math.floor(ms / BLOCK_MS) * BLOCK_MS;
export const normalizeFrequency = n => Number.isInteger(Number(n)) ? Math.max(0, Math.min(3, Number(n))) : 0;
// One randomized time in each equally sized subdivision; no bunching, no catch-up
// for earlier missed/idle times and no extra captures after switching tasks.
export function planScreenshots(start, count, now = start, random = Math.random) {
  count = normalizeFrequency(count);
  if (!count) return [];
  const width = BLOCK_MS / count;
  const margin = 5000;
  return Array.from({ length: count }, (_, i) => {
    const lo = start + i * width + margin;
    const hi = start + (i + 1) * width - margin;
    return Math.floor(lo + (hi - lo) * random());
  }).filter(at => at >= now);
}
export function effectiveSettings(global, profile = {}) {
  const result = { ...global };
  for (const k of ['screenshot_frequency','blur_screenshots','notify_screenshots','capture_all_monitors','app_usage_enabled','website_usage_enabled','idle_minutes']) {
    if (profile[k] !== null && profile[k] !== undefined) result[k] = profile[k];
  }
  result.screenshot_frequency = global.screenshots_enabled === false ? 0 : normalizeFrequency(result.screenshot_frequency);
  result.screenshots_enabled = result.screenshot_frequency > 0;
  return result;
}
