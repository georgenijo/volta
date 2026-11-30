import XCTest
@testable import Volta

/// Battery care from fixture stops and sessions: no network, no live car.
@MainActor
final class BatteryCareTests: XCTestCase {
    /// 2026-11-15 12:00 UTC.
    private let now = Date(timeIntervalSince1970: 1_794_744_000)

    private func stop(_ id: Int, hoursAgo: Double, hours: Double, from a: Int?, to b: Int?, open: Bool = false) -> IdleSummary {
        let start = now.addingTimeInterval(-hoursAgo * 3600)
        return IdleSummary(id: id, start: start, end: open ? nil : start.addingTimeInterval(hours * 3600), address: nil,
                           placeName: "Home", durationMin: hours * 60, startBatteryLevel: a, endBatteryLevel: b,
                           rangeLostKm: nil, energyLostKwh: nil, sentryMinutes: nil, climateMinutes: nil, asleepMinutes: nil)
    }

    private func charge(_ id: Int, daysAgo: Double = 1, from a: Int?, to b: Int?, fast: Bool = false, open: Bool = false) -> ChargeSummary {
        let start = now.addingTimeInterval(-daysAgo * 86_400)
        return ChargeSummary(id: id, start: start, end: open ? nil : start.addingTimeInterval(3600), address: nil, placeName: nil,
                             energyAddedKwh: nil, energyUsedKwh: nil, startBatteryLevel: a, endBatteryLevel: b,
                             durationMin: 60, maxPowerKw: nil, fastCharger: fast, cost: nil, currency: nil, outsideTempAvgC: nil)
    }

    private func care(idles: [IdleSummary] = [], charges: [ChargeSummary] = [], from: Date? = nil) -> BatteryCare {
        BatteryCare(idles: idles, charges: charges, from: from, now: now)
    }

    private func minutes(_ c: BatteryCare, _ lower: Int) -> Double {
        c.bands.first { $0.lower == lower }!.minutes
    }

    // MARK: Parked bands

    func testEveryBandIsPresentInOrder() {
        let c = care()
        XCTAssertEqual(c.bands.map(\.lower), [0, 20, 50, 80, 90])
        XCTAssertEqual(c.bands.map(\.label), ["Below 20%", "20–50%", "50–80%", "80–90%", "90–100%"])
        XCTAssertTrue(c.isEmpty)
        XCTAssertNil(c.highShare, "no parked time is unknown, not 0%")
    }

    func testFlatStopFallsInOneBandWithLowerBoundInclusive() {
        let c = care(idles: [stop(1, hoursAgo: 10, hours: 4, from: 80, to: 80), stop(2, hoursAgo: 30, hours: 2, from: 100, to: 100)])
        XCTAssertEqual(minutes(c, 80), 240, accuracy: 1e-9, "80% belongs to 80–90%")
        XCTAssertEqual(minutes(c, 90), 120, accuracy: 1e-9, "100% belongs to the top band")
        XCTAssertEqual(try XCTUnwrap(c.highShare), 1.0 / 3, accuracy: 1e-9)
    }

    func testSlopingStopIsSharedByTheLengthInsideEachBand() {
        // 95 → 85 over 10 h: half above 90, half below.
        let c = care(idles: [stop(1, hoursAgo: 20, hours: 10, from: 95, to: 85)])
        XCTAssertEqual(minutes(c, 90), 300, accuracy: 1e-9)
        XCTAssertEqual(minutes(c, 80), 300, accuracy: 1e-9)
        XCTAssertEqual(c.knownMinutes, 600, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(c.highShare), 0.5, accuracy: 1e-9)
    }

    func testOneRecordedLevelHoldsAndNoLevelIsUnknown() {
        let c = care(idles: [stop(1, hoursAgo: 10, hours: 3, from: 15, to: nil),
                             stop(2, hoursAgo: 20, hours: 5, from: nil, to: nil)])
        XCTAssertEqual(minutes(c, 0), 180, accuracy: 1e-9)
        XCTAssertEqual(c.unknownMinutes, 300, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(c.lowShare), 1, accuracy: 1e-9, "unknown time is left out of the shares")
    }

    func testOpenStopRunsToNow() {
        let c = care(idles: [stop(1, hoursAgo: 6, hours: 999, from: 92, to: nil, open: true)])
        XCTAssertEqual(minutes(c, 90), 360, accuracy: 1e-9)
    }

    func testStopsAreClippedToTheWindowAlongTheirLine() {
        // 60 → 40 over 10 h, starting 12 h ago; the window opens 7 h ago.
        // At the window's start (5 h in) the level is 50; it ends at 40 two hours ago.
        let from = now.addingTimeInterval(-7 * 3600)
        let c = care(idles: [stop(1, hoursAgo: 12, hours: 10, from: 60, to: 40),
                             stop(2, hoursAgo: 30, hours: 4, from: 90, to: 90)], from: from)
        XCTAssertEqual(c.knownMinutes, 300, accuracy: 1e-9)
        XCTAssertEqual(minutes(c, 20), 300, accuracy: 1e-9, "50 → 40 lies wholly in 20–50%")
        XCTAssertEqual(minutes(c, 50), 0, accuracy: 1e-9)
        XCTAssertEqual(minutes(c, 90), 0, accuracy: 1e-9, "a stop before the window counts for nothing")
    }

    func testLevelsOutsideZeroToHundredAreClamped() {
        let c = care(idles: [stop(1, hoursAgo: 5, hours: 1, from: 104, to: 104)])
        XCTAssertEqual(minutes(c, 90), 60, accuracy: 1e-9)
    }

    // MARK: Charging levels

    func testUsualLimitIsTheMedianOfACSessionsOnly() {
        let c = care(charges: [charge(1, from: 40, to: 80), charge(2, from: 30, to: 90), charge(3, from: 50, to: 80),
                               charge(4, from: 10, to: 100), charge(5, from: 10, to: 60, fast: true)])
        XCTAssertEqual(c.acSessions, 4)
        XCTAssertEqual(c.usualLimit, 85, "median of 80, 80, 90, 100; the DC session's 60 is left out")
        XCTAssertEqual(c.usualPlugIn, 30)
        XCTAssertEqual(c.sessions, 5)
        XCTAssertEqual(c.fastSessions, 1)
        XCTAssertEqual(c.lowPlugIns, 2)
        XCTAssertEqual(c.fullCharges, 1)
        XCTAssertEqual(try XCTUnwrap(c.averageAdded), (40 + 60 + 30 + 90 + 50) / 5.0, accuracy: 1e-9)
    }

    func testOpenSessionsAndSessionsWithoutLevelsAreNotCounted() {
        let c = care(charges: [charge(1, from: 20, to: nil, open: true), charge(2, from: nil, to: nil), charge(3, from: 45, to: nil)])
        XCTAssertEqual(c.sessions, 1)
        XCTAssertNil(c.usualLimit)
        XCTAssertEqual(c.usualPlugIn, 45)
        XCTAssertNil(c.averageAdded, "no session has both levels")
        XCTAssertFalse(c.isEmpty)
    }

    func testSessionsBeforeTheWindowAreLeftOut() {
        let from = now.addingTimeInterval(-10 * 86_400)
        let c = care(charges: [charge(1, daysAgo: 30, from: 20, to: 100), charge(2, daysAgo: 2, from: 50, to: 80)], from: from)
        XCTAssertEqual(c.sessions, 1)
        XCTAssertEqual(c.fullCharges, 0)
        XCTAssertNil(c.lastFullCharge)
    }

    func testLastFullChargeIsTheLatest() {
        let older = charge(1, daysAgo: 20, from: 30, to: 100), newer = charge(2, daysAgo: 3, from: 50, to: 100)
        let c = care(charges: [newer, older])
        XCTAssertEqual(c.fullCharges, 2)
        XCTAssertEqual(c.lastFullCharge, newer.end)
    }

    func testBinsPutHundredOnItsOwnAndSpanKeepsEmptyGaps() {
        let bins = BatteryCare.bins([80, 85, 89, 100, 60, -3, 120])
        XCTAssertEqual(bins.count, 11)
        XCTAssertEqual(bins[8].sessions, 3)
        XCTAssertEqual(bins[6].sessions, 1)
        XCTAssertEqual(bins[0].sessions, 1, "a negative level clamps to the lowest bin")
        XCTAssertEqual(bins[10].sessions, 2, "100 and above share the full bin")
        XCTAssertEqual(bins[10].label, "100")
        XCTAssertEqual(bins[8].label, "80s")
        let span = BatteryCare.occupiedSpan(BatteryCare.bins([62, 81]))
        XCTAssertEqual(span.map(\.lower), [60, 70, 80])
        XCTAssertEqual(span.map(\.sessions), [1, 0, 1])
        XCTAssertTrue(BatteryCare.occupiedSpan(BatteryCare.bins([])).isEmpty)
    }

    func testMedian() {
        XCTAssertNil(BatteryCare.median([]))
        XCTAssertEqual(BatteryCare.median([70]), 70)
        XCTAssertEqual(BatteryCare.median([90, 70, 80]), 80)
        XCTAssertEqual(BatteryCare.median([80, 85]), 82.5)
    }

    func testParkedTimeWords() {
        XCTAssertEqual(BatteryCare.parkedTime(40), "40 min")
        XCTAssertEqual(BatteryCare.parkedTime(17 * 60 + 10), "17 h")
        XCTAssertEqual(BatteryCare.parkedTime(12.5 * 1440), "12.5 days")
    }

    // MARK: Fetch

    func testFetchReadsTheMockYear() async throws {
        let snapshot = try await BatteryCareView.fetch(source: MockDataSource(now: now), vehicleID: MockDataSource.vehicleID, now: now)
        XCTAssertTrue(snapshot.isComplete)
        XCTAssertFalse(snapshot.care.isEmpty)
        XCTAssertGreaterThan(snapshot.care.knownMinutes, 0)
        XCTAssertGreaterThan(snapshot.care.sessions, 0)
        let empty = try await BatteryCareView.fetch(source: MockDataSource(empty: true, now: now), vehicleID: MockDataSource.vehicleID, now: now)
        XCTAssertTrue(empty.care.isEmpty)
    }
}
