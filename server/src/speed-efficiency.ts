import type { DB, Row } from './db';
import { invalid } from './errors';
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
 * battery's (driving plus climate and other loads; regen is negative), as
 * TeslaMate records it. */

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

export type SpeedEfficiencyInput = { from: string | null; to: string | null };
export type SpeedBand = { minKph: number; maxKph: number | null; distanceKm: number; energyKwh: number; whPerKm: number | null;
  minutes: number; intervals: number; drives: number };
export type SpeedEfficiency = {
  vehicleId: number; source: 'teslamate'; from: Date; to: Date;
  bandKph: number; minSpeedKph: number; maxGapSeconds: number; minBandKm: number;
  bands: SpeedBand[];
  coverage: { drives: number; distanceKm: number; minutes: number; intervals: number; belowMinSpeedKm: number; whPerKm: number | null };
};

export function speedEfficiencyInput(query: Record<string, string | undefined>): SpeedEfficiencyInput {
  const from = timestamp(query.from), to = timestamp(query.to);
  if (from && to && from >= to) throw invalid('from must precede to');
  return { from, to };
}

const whPerKm = (kwh: number, km: number) => km >= minBandKm ? kwh * 1000 / km : null;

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
  constructor(private sql: DB, private clock: () => Date = () => new Date()) {}

  async read(id: number, input: SpeedEfficiencyInput): Promise<SpeedEfficiency> {
    const now = this.clock(), to = input.to ?? now.toISOString();
    if (input.from && !input.to && +new Date(input.from) >= +now) throw invalid('from must precede to');
    const from = input.from ?? new Date(+new Date(to) - defaultDays * 86_400_000).toISOString();
    // positions.date is UTC without a zone. lag() runs over every row of the
    // drive in the window before any null filter, so a sample missing speed
    // or power breaks the chain on both sides instead of being bridged.
    // Band index: 0 is [minSpeedKph, minSpeedKph+bandKph); the top band is open.
    // GROUPING SETS adds one totals row (band NULL) whose distinct drive count
    // is exact, not a sum of per-band counts.
    const top = (topBandKph - minSpeedKph) / bandKph;
    const rows = await this.sql`WITH samples AS (
        SELECT drive_id, date, speed, power,
          lag(date) OVER w AS prev_date, lag(speed) OVER w AS prev_speed, lag(power) OVER w AS prev_power
        FROM public.positions
        WHERE car_id = ${id} AND drive_id IS NOT NULL AND date >= ${from}::timestamp AND date < ${to}::timestamp
        WINDOW w AS (PARTITION BY drive_id ORDER BY date, id)
      ), intervals AS (
        SELECT drive_id, extract(epoch FROM date - prev_date)::float8 AS dt,
          (speed + prev_speed) / 2.0::float8 AS kph, (power + prev_power) / 2.0::float8 AS kw
        FROM samples
        WHERE prev_date IS NOT NULL AND speed IS NOT NULL AND prev_speed IS NOT NULL AND power IS NOT NULL AND prev_power IS NOT NULL
          AND speed BETWEEN 0 AND ${plausible.maxSpeedKph} AND prev_speed BETWEEN 0 AND ${plausible.maxSpeedKph}
          AND abs(power) <= ${plausible.maxAbsPowerKw} AND abs(prev_power) <= ${plausible.maxAbsPowerKw}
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
      vehicleId: id, source: 'teslamate', from: new Date(from), to: new Date(to),
      bandKph, minSpeedKph, maxGapSeconds, minBandKm, bands,
      coverage: { drives: Number(total?.drives ?? 0), distanceKm: km, minutes: Number(total?.seconds ?? 0) / 60,
        intervals: Number(total?.n ?? 0), belowMinSpeedKm: Number(total?.slow_km ?? 0), whPerKm: whPerKm(kwh, km) },
    };
  }
}
