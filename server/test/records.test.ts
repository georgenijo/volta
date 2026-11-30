import { expect, test } from 'bun:test';
import { computeRecords, efficientMinKm, localDay } from '../src/records';

// Synthetic rows only: the shape the drive and charge lists return.
const at = (iso: string) => new Date(iso);
const drive = (id: number, start: string, fields: Record<string, unknown> = {}) => ({
  id, start: at(start), end: at(start), distanceKm: 20, durationMin: 30, energyUsedKwh: 3, efficiencyWhPerKm: 150, ...fields,
});
const charge = (id: number, start: string, fields: Record<string, unknown> = {}) => ({
  id, start: at(start), end: at(start), energyAddedKwh: 20, maxPowerKw: 11, fastCharger: false, ...fields,
});

test('picks the longest, longest-running and most efficient finished drives', () => {
  const r = computeRecords(1, 'UTC', [
    drive(1, '2026-03-01T08:00:00Z', { distanceKm: 40, durationMin: 50 }),
    drive(2, '2026-03-02T08:00:00Z', { distanceKm: 25, durationMin: 95, efficiencyWhPerKm: 120 }),
    drive(3, '2026-03-03T08:00:00Z', { distanceKm: 500, durationMin: 400, end: null }),
  ], []);
  expect(r.driveCount).toBe(2);
  expect(r.drives.longestKm).toEqual({ id: 1, start: at('2026-03-01T08:00:00Z'), value: 40 });
  expect(r.drives.longestMin?.id).toBe(2);
  expect(r.drives.mostEfficientWhPerKm).toEqual({ id: 2, start: at('2026-03-02T08:00:00Z'), value: 120 });
  expect(r.drives.efficiencyDrives).toBe(2);
  expect(r.firstDriveAt).toEqual(at('2026-03-01T08:00:00Z'));
});

test('efficiency needs measured energy and the minimum distance; bad values are skipped, not zero', () => {
  const r = computeRecords(1, 'UTC', [
    drive(1, '2026-03-01T08:00:00Z', { distanceKm: efficientMinKm - 0.1, efficiencyWhPerKm: 40 }),
    drive(2, '2026-03-01T09:00:00Z', { energyUsedKwh: null, efficiencyWhPerKm: 90 }),
    drive(3, '2026-03-01T10:00:00Z', { efficiencyWhPerKm: -5 }),
    drive(4, '2026-03-01T11:00:00Z', { efficiencyWhPerKm: Number.NaN }),
    drive(5, '2026-03-01T12:00:00Z', { distanceKm: efficientMinKm, efficiencyWhPerKm: 170 }),
  ], []);
  expect(r.drives.mostEfficientWhPerKm?.id).toBe(5);
  expect(r.drives.efficiencyDrives).toBe(1);
  const none = computeRecords(1, 'UTC', [drive(1, '2026-03-01T08:00:00Z', { energyUsedKwh: null })], []);
  expect(none.drives.mostEfficientWhPerKm).toBeNull();
  expect(none.drives.efficiencyDrives).toBe(0);
});

test('ties go to the earliest row, then the lower id', () => {
  const r = computeRecords(1, 'UTC', [
    drive(9, '2026-03-02T08:00:00Z'), drive(7, '2026-03-01T08:00:00Z'), drive(3, '2026-03-01T08:00:00Z'),
  ], []);
  expect(r.drives.longestKm?.id).toBe(3);
  expect(r.drives.mostEfficientWhPerKm?.id).toBe(3);
});

test('days follow the requested zone: distance by start day and the longest daily streak', () => {
  // 2026-03-08 is the US spring-forward day: a 23-hour local day must not break the streak.
  const rows = [
    drive(1, '2026-03-07T20:00:00Z', { distanceKm: 30 }),
    drive(2, '2026-03-08T07:30:00Z', { distanceKm: 70 }), // still 03-07 in Los Angeles
    drive(3, '2026-03-08T20:00:00Z', { distanceKm: 10 }),
    drive(4, '2026-03-09T20:00:00Z', { distanceKm: 10 }),
    drive(5, '2026-03-12T20:00:00Z', { distanceKm: 10 }),
  ];
  const la = computeRecords(1, 'America/Los_Angeles', rows, []);
  expect(la.days.mostDistanceKm).toEqual({ day: '2026-03-07', value: 100, driveCount: 2 });
  expect(la.days.longestStreak).toEqual({ days: 3, firstDay: '2026-03-07', lastDay: '2026-03-09' });
  const utc = computeRecords(1, 'UTC', rows, []);
  expect(utc.days.mostDistanceKm).toEqual({ day: '2026-03-08', value: 80, driveCount: 2 });
  expect(utc.days.longestStreak).toEqual({ days: 3, firstDay: '2026-03-07', lastDay: '2026-03-09' });
  // Equal streaks: the earlier run keeps the record.
  const split = computeRecords(1, 'UTC', [drive(1, '2026-01-01T12:00:00Z'), drive(2, '2026-01-05T12:00:00Z')], []);
  expect(split.days.longestStreak).toEqual({ days: 1, firstDay: '2026-01-01', lastDay: '2026-01-01' });
  // Float sums tie with an equal single drive: the earlier day keeps the record.
  const tie = computeRecords(1, 'UTC', [drive(1, '2026-01-01T08:00:00Z', { distanceKm: 10.1 }), drive(2, '2026-01-01T09:00:00Z', { distanceKm: 20.2 }),
    drive(3, '2026-01-02T08:00:00Z', { distanceKm: 30.3 })], []);
  expect(tie.days.mostDistanceKm).toEqual({ day: '2026-01-01', value: 30.3, driveCount: 2 });
  // Exact at half-metre boundaries too: 2.5 + 2.5025 km ties a later 5.0025 km day.
  const half = computeRecords(1, 'UTC', [drive(1, '2026-01-01T08:00:00Z', { distanceKm: 2.5 }), drive(2, '2026-01-01T09:00:00Z', { distanceKm: 2.5025 }),
    drive(3, '2026-01-02T08:00:00Z', { distanceKm: 5.0025 })], []);
  expect(half.days.mostDistanceKm).toEqual({ day: '2026-01-01', value: 5.0025, driveCount: 2 });
  // Streaks cross month and year ends.
  const year = computeRecords(1, 'UTC', [drive(1, '2025-12-31T12:00:00Z'), drive(2, '2026-01-01T12:00:00Z')], []);
  expect(year.days.longestStreak?.days).toBe(2);
});

test('charge records use finished sessions with measured energy and power', () => {
  const r = computeRecords(1, 'UTC', [], [
    charge(1, '2026-03-01T08:00:00Z', { energyAddedKwh: 55, maxPowerKw: 11 }),
    charge(2, '2026-03-02T08:00:00Z', { energyAddedKwh: 30, maxPowerKw: 180, fastCharger: true }),
    charge(3, '2026-03-03T08:00:00Z', { energyAddedKwh: 70, maxPowerKw: 250, end: null }),
    charge(4, '2026-03-04T08:00:00Z', { energyAddedKwh: null, maxPowerKw: null }),
  ]);
  expect(r.chargeCount).toBe(3);
  expect(r.charges.mostEnergyKwh).toEqual({ id: 1, start: at('2026-03-01T08:00:00Z'), value: 55 });
  expect(r.charges.highestPowerKw).toEqual({ id: 2, start: at('2026-03-02T08:00:00Z'), value: 180 });
});

test('no history gives null records and zero counts', () => {
  expect(computeRecords(2, 'UTC', [], [])).toEqual({
    vehicleId: 2, timeZone: 'UTC', driveCount: 0, chargeCount: 0, firstDriveAt: null,
    drives: { longestKm: null, longestMin: null, mostEfficientWhPerKm: null, efficiencyDrives: 0 },
    days: { mostDistanceKm: null, longestStreak: null },
    charges: { mostEnergyKwh: null, highestPowerKw: null },
  });
});

test('localDay formats the calendar day in the zone', () => {
  expect(localDay(at('2026-01-01T07:59:00Z'), 'America/Los_Angeles')).toBe('2025-12-31');
  expect(localDay(at('2026-01-01T08:00:00Z'), 'America/Los_Angeles')).toBe('2026-01-01');
});
