import { expect, test } from 'bun:test';
import { minBandKm, shapeBands, speedEfficiencyInput } from '../src/speed-efficiency';

// Synthetic per-band sums in the shape the query returns (band NULL is the totals row).
test('bands come out in speed order with an open top band; empty and slow rows are dropped', () => {
  const { bands, total } = shapeBands([
    { band: 15, km: 2, kwh: 0.6, seconds: 40, n: 4, drives: '1' },
    { band: null, km: 12.5, kwh: 2.1, seconds: 900, n: 80, drives: '3', slow_km: 0.4 },
    { band: 0, km: 10, kwh: 1.2, seconds: 3000, n: 70, drives: '2' },
    { band: 3, km: 0.5, kwh: 0.3, seconds: 30, n: 6, drives: '1' },
    { band: -1, km: null, kwh: null, seconds: null, n: 0, drives: '0', slow_km: 0.4 },
    { band: 7, km: 0, kwh: 0, seconds: 0, n: 0, drives: '0' },
  ]);
  expect(bands.map(b => [b.minKph, b.maxKph])).toEqual([[10, 20], [40, 50], [160, null]]);
  expect(bands[0]).toEqual({ minKph: 10, maxKph: 20, distanceKm: 10, energyKwh: 1.2, whPerKm: 120, minutes: 50, intervals: 70, drives: 2 });
  // Below the minimum distance a band reports its sums but no Wh/km.
  expect(bands[1]!.distanceKm).toBeLessThan(minBandKm); expect(bands[1]!.whPerKm).toBeNull();
  expect(bands[2]!.whPerKm).toBeCloseTo(300);
  expect(total?.slow_km).toBe(0.4);
});

test('input accepts UTC instants only and requires from before to', () => {
  expect(speedEfficiencyInput({})).toEqual({ from: null, to: null });
  expect(speedEfficiencyInput({ from: '2026-01-01T00:00:00Z' }).from).toBe('2026-01-01T00:00:00.000000Z');
  expect(() => speedEfficiencyInput({ from: '2026-01-01' })).toThrow();
  expect(() => speedEfficiencyInput({ from: '2026-02-01T00:00:00Z', to: '2026-02-01T00:00:00Z' })).toThrow();
});
