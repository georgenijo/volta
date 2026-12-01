import type { DB, Row } from './db';
import { ApiError, invalid } from './errors';
import { timestamp } from './validation';

/** Efficiency by speed (parity S3): battery energy per distance in 10 km/h
 * speed bands, from TeslaMate's recorded drive positions. Read-only: one
 * SELECT, no writes, no Tesla or third-party calls.
 *
 * Each pair of consecutive positions of one drive is an interval. Its speed
 * and power are the means of its two ends, its distance is that speed times
 * its duration and its energy that power times its duration (trapezoids), so
 * a band's Wh/km is distance-weighted. An interval counts only when both ends
 * recorded speed and power and it lasts at most `maxGapSeconds`; anything
 * longer is a gap in the record, never bridged or interpolated. Power is the
 * `power` field TeslaMate records (regen negative); energy is an estimate
 * integrated from it, not a metered figure.
 *
 * Off by default (SPEED_EFFICIENCY_ENABLED): the query reads and sorts every
 * drive sample in its window, so one instance runs at most one at a time and
 * a concurrent request is refused rather than queued on the shared pool. */

/** Width of a speed band. */
export const bandKph = 10;
/** Intervals slower than this are stop-and-go or parking manoeuvres, whose
 * Wh/km is dominated by standing loads; their distance is reported, not banded. */
export const minSpeedKph = 10;
/** Speeds at or above this share one open-ended top band. */
export const topBandKph = 160;
/** Longer intervals are recording gaps (the app's trip timeline uses the same 120 s). */
export const maxGapSeconds = 120;
/** A band with less recorded distance states no Wh/km: too little to be meaningful. */
export const minBandKm = 1;
/** Without `from`, the window is the past year. */
export const defaultDays = 365;
/** Values outside these bounds are sensor faults, not driving. */
export const plausible = { maxSpeedKph: 300, maxAbsPowerKw: 1000 } as const;

/** The effective window: validated UTC instants with six fractional digits. */
export type SpeedEfficiencyWindow = { from: string; to: string };
export type SpeedBand = { minKph: number; maxKph: number | null; distanceKm: number; energyKwh: number; whPerKm: number | null;
  minutes: number; intervals: number; drives: number };
export type SpeedEfficiency = {
  vehicleId: number; source: 'teslamate'; from: string; to: string;
  bandKph: number; minSpeedKph: number; maxGapSeconds: number; minBandKm: number;
  bands: SpeedBand[];
  coverage: { drives: number; distanceKm: number; minutes: number; intervals: number; belowMinSpeedKm: number; whPerKm: number | null };
};

/** Shifts a validated `…SS.ffffffZ` instant by whole days, keeping its microseconds. */
export function shiftDays(at: string, days: number): string {
  const ms = new Date(at.slice(0, 23) + 'Z').getTime() + days * 86_400_000;
  return new Date(ms).toISOString().slice(0, 23) + at.slice(23, 26) + 'Z';
}

/** PostgreSQL timestamps have no year 0; earlier instants are refused, not a 503. */
const supported = (at: string) => /^\d{4}/.test(at) && at.slice(0, 4) >= '0001';

/** Resolves and validates the whole window (400 on any problem) before the
 * route looks up the vehicle or checks the flag: `to` defaults to `now`, `from`
 * to `defaultDays` before `to`; `from` must precede `to`; both from year 0001. */
export function speedEfficiencyWindow(query: Record<string, string | undefined>, now: Date): SpeedEfficiencyWindow {
  const from = timestamp(query.from), to = timestamp(query.to) ?? timestamp(now.toISOString())!;
  const start = from ?? shiftDays(to, -defaultDays);
  if (!supported(start) || !supported(to)) throw invalid('Dates must be in year 0001 or later');
  if (start >= to) throw invalid('from must precede to');
  return { from: start, to };
}

/** Below `minBandKm` no Wh/km is stated. The tolerance (1 µm) keeps a float
 * sum such as 180 one-second intervals at 20 km/h (0.9999999999999974) at 1 km. */
const whPerKm = (kwh: number, km: number) => km >= minBandKm - 1e-9 ? kwh * 1000 / km : null;

/** Shapes the per-band sums the query returns: bands in speed order, only
 * those with recorded distance (an empty band is absent, never zero). */
export function shapeBands(rows: Row[]): { bands: SpeedBand[]; total: Row | undefined } {
  const total = rows.find(r => r.band === null);
  const bands = rows.filter(r => r.band !== null && r.band >= 0 && Number(r.km) > 0)
    .map(r => {
      const minKph = minSpeedKph + Number(r.band) * bandKph, km = Number(r.km), kwh = Number(r.kwh);
      return { minKph, maxKph: minKph >= topBandKph ? null : minKph + bandKph,
        distanceKm: km, energyKwh: kwh, whPerKm: whPerKm(kwh, km), minutes: Number(r.seconds) / 60, intervals: Number(r.n), drives: Number(r.drives) };
    })
    .sort((a, b) => a.minKph - b.minKph);
  return { bands, total };
}

export class SpeedEfficiencyHistory {
  private running = false;
  constructor(private sql: DB) {}

  /** `window` comes from `speedEfficiencyWindow`. */
  async read(id: number, window: SpeedEfficiencyWindow): Promise<SpeedEfficiency> {
    if (this.running) throw new ApiError(429, 'busy', 'An efficiency-by-speed request is already running; retry shortly');
    this.running = true;
    try { return await this.query(id, window.from, window.to); } finally { this.running = false; }
  }

  private async query(id: number, from: string, to: string): Promise<SpeedEfficiency> {
    // positions.date is UTC without a zone; the bounds are the validated
    // microsecond strings, and the response repeats them unchanged.
    // `points` collapses rows sharing one drive and timestamp: values that
    // agree become one sample, a disagreement (or no value) leaves that field
    // null, so the result never depends on insertion order. lag() then runs
    // over every point of the drive before any null filter, so a sample
    // missing or contradicting speed or power breaks the chain on both sides
    // instead of being bridged.
    // Band index: 0 is [minSpeedKph, minSpeedKph+bandKph); the top band is open.
    // GROUPING SETS adds one totals row (band NULL) whose distinct drive count
    // is exact, not a sum of per-band counts.
    const top = (topBandKph - minSpeedKph) / bandKph;
    const rows = await this.sql`WITH points AS (
        SELECT drive_id, date,
          CASE WHEN min(speed) = max(speed) THEN min(speed) END AS speed,
          CASE WHEN min(power) = max(power) THEN min(power) END AS power
        FROM public.positions
        WHERE car_id = ${id} AND drive_id IS NOT NULL AND date >= ${from}::timestamp AND date < ${to}::timestamp
        GROUP BY drive_id, date
      ), samples AS (
        SELECT drive_id, date, speed, power,
          lag(date) OVER w AS prev_date, lag(speed) OVER w AS prev_speed, lag(power) OVER w AS prev_power
        FROM points
        WINDOW w AS (PARTITION BY drive_id ORDER BY date)
      ), intervals AS (
        SELECT drive_id, extract(epoch FROM date - prev_date)::float8 AS dt,
          (speed + prev_speed) / 2.0::float8 AS kph, (power + prev_power) / 2.0::float8 AS kw
        FROM samples
        WHERE prev_date IS NOT NULL AND speed IS NOT NULL AND prev_speed IS NOT NULL AND power IS NOT NULL AND prev_power IS NOT NULL
          AND speed BETWEEN 0 AND ${plausible.maxSpeedKph} AND prev_speed BETWEEN 0 AND ${plausible.maxSpeedKph}
          -- BETWEEN, not abs(): power is smallint and abs(-32768) overflows.
          AND power BETWEEN ${-plausible.maxAbsPowerKw} AND ${plausible.maxAbsPowerKw}
          AND prev_power BETWEEN ${-plausible.maxAbsPowerKw} AND ${plausible.maxAbsPowerKw}
      ), banded AS (
        SELECT drive_id, dt, kph, kw,
          CASE WHEN kph < ${minSpeedKph} THEN -1 ELSE least(floor((kph - ${minSpeedKph}) / ${bandKph})::integer, ${top}) END AS band
        FROM intervals WHERE dt > 0 AND dt <= ${maxGapSeconds}
      )
      SELECT band, sum(kph * dt / 3600) FILTER (WHERE band >= 0) AS km, sum(kw * dt / 3600) FILTER (WHERE band >= 0) AS kwh,
        sum(dt) FILTER (WHERE band >= 0) AS seconds, count(*) FILTER (WHERE band >= 0) AS n,
        count(DISTINCT drive_id) FILTER (WHERE band >= 0) AS drives,
        sum(kph * dt / 3600) FILTER (WHERE band < 0) AS slow_km
      FROM banded GROUP BY GROUPING SETS ((band), ())`;
    const { bands, total } = shapeBands(rows);
    const km = Number(total?.km ?? 0), kwh = Number(total?.kwh ?? 0);
    return {
      vehicleId: id, source: 'teslamate', from, to,
      bandKph, minSpeedKph, maxGapSeconds, minBandKm, bands,
      coverage: { drives: Number(total?.drives ?? 0), distanceKm: km, minutes: Number(total?.seconds ?? 0) / 60,
        intervals: Number(total?.n ?? 0), belowMinSpeedKm: Number(total?.slow_km ?? 0), whPerKm: whPerKm(kwh, km) },
    };
  }
}
