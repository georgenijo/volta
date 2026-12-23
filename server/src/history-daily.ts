import type { DB } from './db';
import { MAX_PAGE_SIZE, sync, window } from './history';
import type { TeslaLink } from './tesla';

// Daily import of Tesla-billed sessions (TESLA_HISTORY_DAILY=true). It is the
// operator's history-sync on a timer, under the same commander call caps.

const DAY = 86_400_000;
// Tesla's pages start at 1 (settled by a live probe).
const FIRST_PAGE = 1, MAX_PAGES = 5;
// Every run rereads this much, so late or corrected bills are picked up.
const LOOKBACK_DAYS = 30;
// A run reaching further back overlaps the last complete window by this much.
const OVERLAP_DAYS = 2;

// Runs at most once in 23 hours per link. Any stored run counts, including one
// that failed or was cut off, so a restart loop or an outage never buys more
// than one attempt a day. Returns null when nothing is due.
export async function importIfDue(store: DB, tesla: TeslaLink, now = new Date(), spacingMs?: number) {
  const { enabled, account } = await tesla.historyLink();
  if (!enabled || !account) return null;
  const [last] = await store`SELECT coalesce(bool_or(started_at > now() - interval '23 hours'), false) AS recent,
      max(window_end) FILTER (WHERE window_complete) AS covered
    FROM volta.tesla_history_syncs WHERE account_key = ${account}`;
  if (last!.recent) return null;
  const covered = last!.covered as Date | null;
  const since = Math.min(now.getTime() - LOOKBACK_DAYS * DAY, covered ? covered.getTime() - OVERLAP_DAYS * DAY : Infinity);
  const w = window(new Date(since).toISOString().slice(0, 19) + 'Z', undefined, MAX_PAGE_SIZE, now);
  return sync(store, tesla, { ...w, firstPage: FIRST_PAGE, maxPages: MAX_PAGES, apply: true }, spacingMs);
}

// Checks soon after start and then hourly; importIfDue decides whether to call.
export function startDailyImport(store: DB, tesla: TeslaLink, log: (entry: object) => void, firstMs = 60_000, everyMs = 3_600_000) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await importIfDue(store, tesla);
      // Counts only: never VINs, sites, session IDs or amounts.
      if (r?.applied) log({ event: 'tesla_history_import', outcome: r.outcome, windowComplete: r.windowComplete, calls: r.calls, received: r.received, rejected: r.rejected, inserted: r.inserted, updated: r.updated });
    } catch (error: any) {
      // Only the error code: messages can name hosts or carry SQL.
      log({ level: 'warn', event: 'tesla_history_import_failed', code: String(error?.code ?? error?.name ?? 'unknown') });
    } finally { running = false; }
  };
  const first = setTimeout(tick, firstMs), hourly = setInterval(tick, everyMs);
  return () => { clearTimeout(first); clearInterval(hourly); };
}
