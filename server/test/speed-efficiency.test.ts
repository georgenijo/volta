import { expect, test } from 'bun:test';
import { SpeedEfficiencyHistory, minBandKm, shapeBands, shiftDays, speedEfficiencyWindow } from '../src/speed-efficiency';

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

test('the window resolves its defaults and refuses every bad bound as input', () => {
  const now = new Date('2026-06-01T00:00:00.000Z');
  expect(speedEfficiencyWindow({}, now)).toEqual({ from: '2025-06-01T00:00:00.000000Z', to: '2026-06-01T00:00:00.000000Z' });
  expect(speedEfficiencyWindow({ from: '2026-01-01T00:00:00Z' }, now).from).toBe('2026-01-01T00:00:00.000000Z');
  // The default from keeps to's microseconds.
  expect(speedEfficiencyWindow({ to: '2026-05-01T00:00:00.000501Z' }, now)).toEqual({ from: '2025-05-01T00:00:00.000501Z', to: '2026-05-01T00:00:00.000501Z' });
  for (const query of [{ from: '2026-01-01' }, { from: '2026-02-01T00:00:00Z', to: '2026-02-01T00:00:00Z' }, { from: '2026-07-01T00:00:00Z' },
    { from: '0000-01-01T00:00:00Z' }, { to: '0001-01-01T00:00:00Z' }])
    expect(() => speedEfficiencyWindow(query, now)).toThrow(expect.objectContaining({ status: 400 }));
});

test('a float sum a hair under the threshold still states Wh/km', () => {
  // 180 one-second intervals at 20 km/h, as PostgreSQL sums them.
  const { bands } = shapeBands([{ band: 1, km: 0.9999999999999974, kwh: 0.15, seconds: 180, n: 180, drives: '1' }]);
  expect(bands[0]!.whPerKm).toBeCloseTo(150);
});

test('default windows keep the microseconds of to', () => {
  expect(shiftDays('2026-03-08T10:00:00.123456Z', -365)).toBe('2025-03-08T10:00:00.123456Z');
});

test('one query at a time per instance; a concurrent request is refused, then the gate reopens', async () => {
  let release!: (rows: object[]) => void;
  const calls: unknown[][] = [];
  const sql = ((_: TemplateStringsArray, ...values: unknown[]) => { calls.push(values); return new Promise(r => { release = r; }); }) as any;
  const history = new SpeedEfficiencyHistory(sql), window = { from: '2025-05-01T00:00:00.000501Z', to: '2026-05-01T00:00:00.000501Z' };
  const first = history.read(1, window);
  await expect(history.read(1, window)).rejects.toMatchObject({ status: 429, code: 'busy' });
  release([]);
  const r = await first;
  // The bounds are queried and echoed exactly.
  expect(r.from).toBe(window.from); expect(r.to).toBe(window.to); expect(calls[0]).toContain(window.to);
  const second = history.read(1, window); release([]);
  expect((await second).bands).toEqual([]);
  // A failed query reopens the gate too.
  const failing = new SpeedEfficiencyHistory((() => Promise.reject(new Error('boom'))) as any);
  await expect(failing.read(1, window)).rejects.toThrow('boom');
  await expect(failing.read(1, window)).rejects.toThrow('boom');
});
