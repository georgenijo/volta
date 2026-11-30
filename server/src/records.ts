import type { Row } from './db';

/** Personal records: Volta-defined bests over every recorded drive and charge.
 * Pure: the caller supplies the same drive and charge rows the lists show
 * (TeslaMate, or the merged Fleet Telemetry view when that is enabled), so a
 * record always names a trip or session the app can open. A record is null
 * when no row qualifies; an unmeasured value is skipped, never read as zero.
 * Only finished drives and sessions count, because an open one is still
 * growing. Ties go to the earliest row: the first to set the mark keeps it. */

/** A drive shorter than this cannot hold the efficiency record: a short hop
 * downhill or on a warm battery reads implausibly low Wh/km. */
export const efficientMinKm = 10;

export type RecordRef = { id: number; start: Date; value: number };
export type DayRecord = { day: string; value: number; driveCount: number };
export type StreakRecord = { days: number; firstDay: string; lastDay: string };
export type Records = {
  vehicleId: number; timeZone: string;
  driveCount: number; chargeCount: number; firstDriveAt: Date | null;
  drives: { longestKm: RecordRef | null; longestMin: RecordRef | null; mostEfficientWhPerKm: RecordRef | null; efficiencyDrives: number };
  days: { mostDistanceKm: DayRecord | null; longestStreak: StreakRecord | null };
  charges: { mostEnergyKwh: RecordRef | null; highestPowerKw: RecordRef | null };
};

/** A finite number above zero, else null (missing, NaN, negative or zero). */
const positive = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

const finished = (rows: Row[]) => rows.filter(r => r.end != null && Number.isFinite(+new Date(r.start)));

/** The best row by `measure` (`higher` or lower wins), earliest start on ties. */
function best(rows: Row[], measure: (row: Row) => number | null, higher = true): RecordRef | null {
  let top: RecordRef | null = null;
  for (const row of rows) {
    const value = measure(row);
    if (value === null) continue;
    const start = new Date(row.start);
    const better = !top || (higher ? value > top.value : value < top.value)
      || (value === top.value && (+start < +top.start || (+start === +top.start && row.id < top.id)));
    if (better) top = { id: row.id, start, value };
  }
  return top;
}

/** `YYYY-MM-DD` of an instant in an IANA zone. */
export function localDay(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const part = (type: string) => parts.find(p => p.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Whole calendar days from one `YYYY-MM-DD` to the next, independent of DST. */
const dayNumber = (day: string) => Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86_400_000;

export function computeRecords(vehicleId: number, timeZone: string, driveRows: Row[], chargeRows: Row[]): Records {
  const drives = finished(driveRows), charges = finished(chargeRows);
  const efficient = drives.filter(r => (positive(r.distanceKm) ?? 0) >= efficientMinKm && positive(r.energyUsedKwh) !== null
    && positive(r.efficiencyWhPerKm) !== null);

  // A drive belongs to the local day it started on, even if it ends after midnight.
  // Distances are summed as whole millimetres, so equal days compare exactly
  // (float sums like 10.1 + 20.2 would otherwise lose a tie to 30.3).
  const byDay = new Map<string, { mm: number; count: number }>();
  for (const row of drives) {
    const day = localDay(new Date(row.start), timeZone);
    const entry = byDay.get(day) ?? { mm: 0, count: 0 };
    entry.mm += Math.round((positive(row.distanceKm) ?? 0) * 1e6); entry.count++;
    byDay.set(day, entry);
  }
  let mostDistanceKm: DayRecord | null = null, mostMm = 0;
  for (const [day, entry] of [...byDay].sort(([a], [b]) => a.localeCompare(b))) {
    if (entry.mm > mostMm) { mostMm = entry.mm; mostDistanceKm = { day, value: entry.mm / 1e6, driveCount: entry.count }; }
  }
  // Consecutive local calendar days with at least one drive; the earliest run wins a tie.
  let longestStreak: StreakRecord | null = null, run: StreakRecord | null = null;
  for (const day of [...byDay.keys()].sort()) {
    const next: StreakRecord = run !== null && dayNumber(day) - dayNumber(run.lastDay) === 1
      ? { days: run.days + 1, firstDay: run.firstDay, lastDay: day } : { days: 1, firstDay: day, lastDay: day };
    if (!longestStreak || next.days > longestStreak.days) longestStreak = next;
    run = next;
  }

  const first = drives.reduce<Date | null>((min, r) => { const at = new Date(r.start); return !min || +at < +min ? at : min; }, null);
  return {
    vehicleId, timeZone, driveCount: drives.length, chargeCount: charges.length, firstDriveAt: first,
    drives: {
      longestKm: best(drives, r => positive(r.distanceKm)),
      longestMin: best(drives, r => positive(r.durationMin)),
      mostEfficientWhPerKm: best(efficient, r => positive(r.efficiencyWhPerKm), false),
      efficiencyDrives: efficient.length,
    },
    days: { mostDistanceKm, longestStreak },
    charges: {
      mostEnergyKwh: best(charges, r => positive(r.energyAddedKwh)),
      highestPowerKw: best(charges, r => positive(r.maxPowerKw)),
    },
  };
}
