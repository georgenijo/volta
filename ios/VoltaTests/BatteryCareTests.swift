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

    func testLevelsOutsideZeroToHundredAreNotRecorded() {
        let c = care(idles: [stop(1, hoursAgo: 5, hours: 1, from: 104, to: 104), stop(2, hoursAgo: 9, hours: 2, from: -1, to: 60)])
        XCTAssertEqual(c.unknownMinutes, 60, accuracy: 1e-9, "a stop with no valid level is unknown, not 100%")
        XCTAssertEqual(minutes(c, 50), 120, accuracy: 1e-9, "the valid end level holds over the stop")
    }

    func testAStopRunningPastNowKeepsItsOwnLine() {
        // 100 → 80 over 2 h, halfway through now: the first hour lies at 100 → 90.
        let c = care(idles: [stop(1, hoursAgo: 1, hours: 2, from: 100, to: 80)])
        XCTAssertEqual(minutes(c, 90), 60, accuracy: 1e-9)
        XCTAssertEqual(minutes(c, 80), 0, accuracy: 1e-9)
    }

    func testUnknownParkedTimeAloneIsNotEmpty() {
        let c = care(idles: [stop(1, hoursAgo: 8, hours: 6, from: nil, to: nil)])
        XCTAssertTrue(c.hasParkedTime)
        XCTAssertFalse(c.isEmpty, "six recorded hours without a level still show, as unknown")
        XCTAssertNil(c.highShare)
        XCTAssertNil(c.share(of: c.bands[0]))
    }

    func testTheEarlierStopIsAddedOnce() {
        let inWindow = [stop(1, hoursAgo: 5, hours: 1, from: 80, to: 80)], earlier = stop(2, hoursAgo: 50, hours: 40, from: 90, to: 90)
        XCTAssertEqual(BatteryCare.stops(inWindow, earlier: earlier).map(\.id), [1, 2])
        XCTAssertEqual(BatteryCare.stops(inWindow, earlier: inWindow[0]).map(\.id), [1])
        XCTAssertEqual(BatteryCare.stops(inWindow, earlier: nil).map(\.id), [1])
    }

    // MARK: Charging levels

    func testUsualLimitIsTheMedianOfACSessionsOnly() {
        let c = care(charges: [charge(1, from: 40, to: 80), charge(2, from: 30, to: 90), charge(3, from: 50, to: 80),
                               charge(4, from: 10, to: 100), charge(5, from: 10, to: 60, fast: true)])
        XCTAssertEqual(c.acSessions, 4)
        XCTAssertEqual(c.usualLimit, 85, "median of 80, 80, 90, 100; the DC session's 60 is left out")
        XCTAssertEqual(c.usualPlugIn, 30)
        XCTAssertEqual(c.sessions, 5)
        XCTAssertEqual(c.startsRecorded, 5)
        XCTAssertEqual(c.endsRecorded, 5)
        XCTAssertEqual(c.fastSessions, 1)
        XCTAssertEqual(c.lowPlugIns, 2)
        XCTAssertEqual(c.fullCharges, 1)
        XCTAssertEqual(try XCTUnwrap(c.averageAdded), (40 + 60 + 30 + 90 + 50) / 5.0, accuracy: 1e-9)
        XCTAssertEqual(c.addedSessions, 5)
    }

    func testOpenSessionsAreLeftOutAndLevelCoverageIsCountedSeparately() {
        let c = care(charges: [charge(1, from: 20, to: nil, open: true), charge(2, from: nil, to: nil, fast: true), charge(3, from: 45, to: nil)])
        XCTAssertEqual(c.sessions, 2, "completed sessions count with or without levels")
        XCTAssertEqual(c.fastSessions, 1, "the charger type is known without a battery level")
        XCTAssertEqual(c.startsRecorded, 1)
        XCTAssertEqual(c.endsRecorded, 0, "no end level: charges to 100% are unknown, not zero")
        XCTAssertNil(c.usualLimit)
        XCTAssertEqual(c.usualPlugIn, 45)
        XCTAssertNil(c.averageAdded, "no session has both levels")
        XCTAssertEqual(c.addedSessions, 0)
        XCTAssertFalse(c.isEmpty)
        XCTAssertEqual(BatteryCare.coverage(c.startsRecorded, of: c.sessions, level: "a start level"), "1 of 2 sessions recorded a start level.")
        XCTAssertNil(BatteryCare.coverage(2, of: 2, level: "a start level"))
    }

    func testSessionsEndingAfterNowOrBeforeTheirStartAreLeftOut() {
        var reversed = charge(2, daysAgo: 2, from: 30, to: 100)
        reversed.end = reversed.start.addingTimeInterval(-60)
        let c = care(charges: [charge(1, daysAgo: 0.01, from: 30, to: 100), reversed, charge(3, daysAgo: 3, from: 40, to: 80)])
        XCTAssertEqual(c.sessions, 1)
        XCTAssertEqual(c.fullCharges, 0)
    }

    func testOutOfRangeChargeLevelsAreNotRecorded() {
        let c = care(charges: [charge(1, from: 30, to: 120), charge(2, from: -5, to: 80)])
        XCTAssertEqual(c.usualLimit, 80, "120% is not a limit")
        XCTAssertEqual(c.fullCharges, 0)
        XCTAssertEqual(c.endsRecorded, 1)
        XCTAssertEqual(c.startsRecorded, 1)
        XCTAssertEqual(c.lowPlugIns, 0)
        XCTAssertEqual(c.chargeTo[10].sessions, 0)
        XCTAssertNil(c.averageAdded, "no session has two valid levels")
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
        let bins = BatteryCare.bins([80, 85, 89, 100, 60, 0, -3, 120])
        XCTAssertEqual(bins.count, 11)
        XCTAssertEqual(bins[8].sessions, 3)
        XCTAssertEqual(bins[6].sessions, 1)
        XCTAssertEqual(bins[0].sessions, 1, "out-of-range levels are dropped")
        XCTAssertEqual(bins[10].sessions, 1, "100 has its own bin")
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

    func testFetchCountsTheStopRunningIntoTheYear() async throws {
        let cutoff = Calendar.current.date(byAdding: .year, value: -1, to: now)!
        // Began a day before the year, ended two days into it; filtered out by start alone.
        let crossing = IdleSummary(id: 7, start: cutoff.addingTimeInterval(-86_400), end: cutoff.addingTimeInterval(2 * 86_400),
                                   address: nil, placeName: nil, durationMin: 3 * 1440, startBatteryLevel: 95, endBatteryLevel: 95,
                                   rangeLostKm: nil, energyLostKwh: nil, sentryMinutes: nil, climateMinutes: nil, asleepMinutes: nil)
        let older = IdleSummary(id: 6, start: cutoff.addingTimeInterval(-10 * 86_400), end: cutoff.addingTimeInterval(-9 * 86_400),
                                address: nil, placeName: nil, durationMin: 1440, startBatteryLevel: 50, endBatteryLevel: 50,
                                rangeLostKm: nil, energyLostKwh: nil, sentryMinutes: nil, climateMinutes: nil, asleepMinutes: nil)
        let source = IdleWindowSource(idles: [stop(8, hoursAgo: 5, hours: 1, from: 60, to: 60), crossing, older])
        let snapshot = try await BatteryCareView.fetch(source: source, vehicleID: MockDataSource.vehicleID, now: now)
        XCTAssertEqual(minutes(snapshot.care, 90), 2 * 1440, accuracy: 1e-6, "the two days inside the year count")
        XCTAssertEqual(minutes(snapshot.care, 50), 60, accuracy: 1e-6, "the older stop adds nothing")
        XCTAssertTrue(snapshot.isComplete)
    }

    func testAFailedEarlierStopReadStillShowsTheYearAsPartial() async throws {
        let source = IdleWindowSource(idles: [stop(8, hoursAgo: 5, hours: 1, from: 60, to: 60)], failsBeforeWindow: true)
        let snapshot = try await BatteryCareView.fetch(source: source, vehicleID: MockDataSource.vehicleID, now: now)
        XCTAssertFalse(snapshot.isComplete)
        XCTAssertTrue(snapshot.chargesComplete, "an idle failure doesn't make charge counts partial")
        XCTAssertFalse(snapshot.idlesComplete)
        XCTAssertEqual(minutes(snapshot.care, 50), 60, accuracy: 1e-6)
    }

    func testPartialChargePagingQualifiesTheChargingZeros() async throws {
        // One DC session loads, then the cursor repeats: older sessions, maybe AC ones to 100%, are missing.
        let source = IdleWindowSource(idles: [stop(8, hoursAgo: 5, hours: 1, from: 60, to: 60)],
                                      charges: [charge(1, from: 40, to: 80, fast: true)], repeatsChargeCursor: true)
        let snapshot = try await BatteryCareView.fetch(source: source, vehicleID: MockDataSource.vehicleID, now: now)
        XCTAssertFalse(snapshot.chargesComplete)
        XCTAssertTrue(snapshot.idlesComplete)
        XCTAssertFalse(snapshot.isComplete)
        XCTAssertEqual(snapshot.care.sessions, 1)
        let copy = snapshot.copy
        XCTAssertEqual(copy.noLimitLine, "No loaded AC session recorded an end level; the history is partial.")
        XCTAssertEqual(copy.fullChargeLine, "No loaded session with an end level reached 100%; the history is partial.")
        XCTAssertEqual(copy.lowPlugInLine, "No loaded session with a start level started below 20%; the history is partial.")
        XCTAssertEqual(copy.completedCaption, "loaded; history partial")
        XCTAssertEqual(copy.fullChargesCaption, "of 1 loaded with an end level")
        for line in [copy.noLimitLine, copy.fullChargeLine, copy.lowPlugInLine] {
            XCTAssertFalse(line.contains("in the past year"), "a partial history makes no claim about the year: \(line)")
        }
    }

    func testCompleteHistoryStatesTheYear() {
        let copy = BatteryCareView.Copy(care: care(charges: [charge(1, from: 40, to: 80, fast: true)]),
                                        isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertEqual(copy.noLimitLine, "No AC session recorded an end level in the past year.")
        XCTAssertEqual(copy.fullChargeLine, "No recorded charge to 100% in the past year.")
        XCTAssertEqual(copy.lowPlugInLine, "No recorded session started below 20%.")
        XCTAssertEqual(copy.completedCaption, "in the past year")
        XCTAssertEqual(copy.noParkedLevelLine, "No parked stops recorded in the past year.")
    }

    func testPartialCountsAreLowerBounds() {
        let c = care(charges: [charge(1, from: 10, to: 100), charge(2, daysAgo: 2, from: 30, to: 70)])
        let partial = BatteryCareView.Copy(care: c, isComplete: false, chargesComplete: false, idlesComplete: true)
        XCTAssertTrue(partial.fullChargeLine.hasPrefix("At least 1 charge to 100%, the latest loaded "), partial.fullChargeLine)
        XCTAssertEqual(partial.lowPlugInLine, "At least 1 session started below 20%.")
        let complete = BatteryCareView.Copy(care: c, isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertTrue(complete.fullChargeLine.hasPrefix("1 charge to 100%, the last "), complete.fullChargeLine)
        XCTAssertEqual(complete.lowPlugInLine, "1 session started below 20%.")
    }

    func testAnEmptyPartialSnapshotSaysNothingLoaded() {
        let empty = BatteryCareView.Snapshot(care: care(), isComplete: false, chargesComplete: false, idlesComplete: false)
        XCTAssertTrue(empty.care.isEmpty)
        XCTAssertEqual(empty.copy.emptyTitle, "No battery history loaded")
        XCTAssertEqual(empty.copy.noParkedLevelLine, "No parked stops loaded; the history is partial.")
        XCTAssertEqual(empty.copy.noSessionsLine, "No completed charging sessions loaded; the history is partial.")
        XCTAssertEqual(empty.copy.fullChargesValue, "—", "zero 100% charges isn't claimed from a partial history")
        XCTAssertEqual(BatteryCareView.Snapshot(care: care()).copy.emptyTitle, "No battery history yet")
        XCTAssertEqual(BatteryCareView.Snapshot(care: care()).copy.fullChargesValue, "0")
    }

    func testPartialChargingWithParkedContentQualifiesEveryCount() async throws {
        // Parked time keeps the Sessions section on screen; no charge loads before the cursor repeats.
        let source = IdleWindowSource(idles: [stop(8, hoursAgo: 5, hours: 1, from: 60, to: 60)], repeatsChargeCursor: true)
        let snapshot = try await BatteryCareView.fetch(source: source, vehicleID: MockDataSource.vehicleID, now: now)
        XCTAssertFalse(snapshot.care.isEmpty, "the page shows content, so the Sessions section is visible")
        XCTAssertEqual(snapshot.care.sessions, 0)
        let copy = snapshot.copy
        XCTAssertEqual(copy.fastValue, "—", "an unloaded history could hold DC sessions")
        XCTAssertEqual(copy.fastCaption, "history partial")
        XCTAssertEqual(copy.fullChargesValue, "—")
        XCTAssertEqual(copy.fullChargesCaption, "history partial")
        XCTAssertEqual(copy.addedCaption, "history partial")
        XCTAssertEqual(copy.completedCaption, "loaded; history partial")
        XCTAssertEqual(copy.lowPlugInLine, "No completed charging sessions loaded; the history is partial.")
    }

    func testDCFastWordingFollowsChargeCompleteness() {
        let c = care(charges: [charge(1, from: 40, to: 80, fast: true), charge(2, daysAgo: 2, from: 30, to: 70)])
        let partial = BatteryCareView.Copy(care: c, isComplete: false, chargesComplete: false, idlesComplete: true)
        XCTAssertEqual(partial.fastValue, "1")
        XCTAssertEqual(partial.fastCaption, "50% of loaded sessions")
        let complete = BatteryCareView.Copy(care: c, isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertEqual(complete.fastCaption, "50% of sessions")
        let none = BatteryCareView.Copy(care: care(), isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertEqual(none.fastValue, "0")
        XCTAssertEqual(none.fastCaption, "no sessions")
    }

    func testPartialHistoryQualifiesEveryShareAndCount() {
        let c = care(idles: [stop(1, hoursAgo: 10, hours: 2, from: 10, to: 10), stop(2, hoursAgo: 5, hours: 2, from: 60, to: 60),
                             stop(3, hoursAgo: 3, hours: 1, from: nil, to: nil)],
                     charges: [charge(1, from: 40, to: 80), charge(2, daysAgo: 2, from: nil, to: nil)])
        let partial = BatteryCareView.Copy(care: c, isComplete: false, chargesComplete: false, idlesComplete: false)
        XCTAssertEqual(partial.parkedSummary, "of 4 h of loaded parked time with a recorded level, over stops longer than 10 minutes.")
        XCTAssertEqual(partial.lowShareLine, "50% of loaded parked time with a recorded level was below 20%.")
        XCTAssertEqual(partial.unknownLine, "1 h of loaded parked time without a recorded level is left out.")
        XCTAssertEqual(partial.bandAccessibilityValue(c.bands[0]), "50% of loaded parked time with a recorded level, 2 h")
        XCTAssertEqual(partial.limitTrailing, "1 AC session loaded")
        XCTAssertEqual(partial.limitSummary, "The middle end level of your loaded AC sessions. DC fast sessions end where you unplug, so they're left out.")
        XCTAssertEqual(partial.plugInTrailing, "1 session loaded")
        XCTAssertEqual(partial.plugInSummary, "The middle level at which a loaded session started.")
        XCTAssertEqual(partial.addedCaption, "average over 1 of 2 loaded with both levels")

        let complete = BatteryCareView.Copy(care: c, isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertEqual(complete.parkedSummary, "of 4 h parked with a recorded level, over stops longer than 10 minutes.")
        XCTAssertEqual(complete.lowShareLine, "50% of parked time with a recorded level was below 20%.")
        XCTAssertEqual(complete.unknownLine, "1 h parked without a recorded level is left out.")
        XCTAssertEqual(complete.bandAccessibilityValue(c.bands[0]), "50% of parked time with a recorded level, 2 h")
        XCTAssertEqual(complete.limitTrailing, "1 AC session")
        XCTAssertEqual(complete.plugInTrailing, "1 session")
        XCTAssertEqual(complete.addedCaption, "average over 1 of 2 with both levels")
    }

    func testPartialChargingWithoutEndLevelsDoesNotSayTheyWereNeverRecorded() {
        let c = care(charges: [charge(1, from: 40, to: nil)])
        let partial = BatteryCareView.Copy(care: c, isComplete: false, chargesComplete: false, idlesComplete: true)
        XCTAssertEqual(partial.fullChargesValue, "—")
        XCTAssertEqual(partial.fullChargesCaption, "no loaded end levels")
        let complete = BatteryCareView.Copy(care: c, isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertEqual(complete.fullChargesCaption, "end levels not recorded")
    }

    func testPartialZerosAreScopedToSessionsWithTheLevel() {
        // One session has both levels; the other recorded neither.
        let c = care(charges: [charge(1, from: 40, to: 80), charge(2, daysAgo: 2, from: nil, to: nil)])
        let partial = BatteryCareView.Copy(care: c, isComplete: false, chargesComplete: false, idlesComplete: true)
        XCTAssertEqual(partial.fullChargeLine,
                       "No loaded session with an end level reached 100%; the history is partial. 1 of 2 sessions recorded an end level.")
        XCTAssertEqual(partial.lowPlugInLine,
                       "No loaded session with a start level started below 20%; the history is partial. 1 of 2 sessions recorded a start level.")
        let complete = BatteryCareView.Copy(care: c, isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertEqual(complete.fullChargeLine, "No recorded charge to 100% in the past year. 1 of 2 sessions recorded an end level.")
        XCTAssertEqual(complete.lowPlugInLine, "No recorded session started below 20%. 1 of 2 sessions recorded a start level.")
    }

    func testARepeatedStopOrSessionCountsOnce() {
        let full = charge(1, from: 10, to: 100), parked = stop(1, hoursAgo: 5, hours: 2, from: 60, to: 60)
        let c = care(idles: [parked, parked], charges: [full, full])
        XCTAssertEqual(c.sessions, 1)
        XCTAssertEqual(c.fullCharges, 1)
        XCTAssertEqual(c.lowPlugIns, 1)
        XCTAssertEqual(c.knownMinutes, 120, accuracy: 1e-6)
    }

    func testARepeatedChargePageIsNotCountedTwice() async throws {
        // The pager appends the repeated page before it notices the cursor came back.
        let source = IdleWindowSource(idles: [stop(8, hoursAgo: 5, hours: 1, from: 60, to: 60)],
                                      charges: [charge(1, from: 10, to: 100)], repeatsChargeCursor: true, repeatsChargePage: true)
        let snapshot = try await BatteryCareView.fetch(source: source, vehicleID: MockDataSource.vehicleID, now: now)
        XCTAssertFalse(snapshot.chargesComplete)
        XCTAssertEqual(snapshot.care.sessions, 1)
        XCTAssertEqual(snapshot.care.fullCharges, 1)
        XCTAssertTrue(snapshot.copy.fullChargeLine.hasPrefix("At least 1 charge to 100%, "), snapshot.copy.fullChargeLine)
        XCTAssertEqual(snapshot.copy.lowPlugInLine, "At least 1 session started below 20%.")
    }

    func testPartialIdlesQualifyTheUnknownParkedLine() {
        let c = care(idles: [stop(1, hoursAgo: 5, hours: 2, from: nil, to: nil)])
        let partial = BatteryCareView.Copy(care: c, isComplete: false, chargesComplete: true, idlesComplete: false)
        XCTAssertEqual(partial.noParkedLevelLine,
                       "No loaded parked stop recorded a battery level, so the time in each band is unknown; the history is partial.")
        let complete = BatteryCareView.Copy(care: c, isComplete: true, chargesComplete: true, idlesComplete: true)
        XCTAssertEqual(complete.noParkedLevelLine,
                       "No parked stop recorded a battery level in the past year, so the time in each band is unknown.")
    }
}

/// Idles filtered by start like the server (`from` inclusive, `to` exclusive),
/// newest first; everything else from the demo source.
private struct IdleWindowSource: VoltaDataSource {
    let base = MockDataSource()
    let idles: [IdleSummary]
    var failsBeforeWindow = false
    var charges: [ChargeSummary] = []
    /// After the first page, keep returning the same cursor: paging stops partial.
    var repeatsChargeCursor = false
    /// With `repeatsChargeCursor`, the repeated cursor returns the first page again.
    var repeatsChargePage = false

    func idles(vehicleID: Int, range: DateRange, cursor: String?) async throws -> Page<IdleSummary> {
        if failsBeforeWindow, range.from == nil { throw URLError(.timedOut) }
        let items = idles.filter { s in (range.from.map { s.start >= $0 } ?? true) && (range.to.map { s.start < $0 } ?? true) }
            .sorted { $0.start > $1.start }
        return Page(items: items, nextCursor: nil)
    }
    func charges(vehicleID: Int, range: DateRange, cursor: String?) async throws -> Page<ChargeSummary> {
        Page(items: cursor == nil || repeatsChargePage ? charges : [], nextCursor: repeatsChargeCursor ? "again" : nil)
    }
    func drives(vehicleID: Int, range: DateRange, cursor: String?) async throws -> Page<DriveSummary> { try await base.drives(vehicleID: vehicleID, range: range, cursor: cursor) }
    func vehicles() async throws -> [Vehicle] { try await base.vehicles() }
    func status(vehicleID: Int) async throws -> VehicleStatus { try await base.status(vehicleID: vehicleID) }
    func summary(vehicleID: Int, range: SummaryRange) async throws -> ActivitySummary { try await base.summary(vehicleID: vehicleID, range: range) }
    func timeline(vehicleID: Int, hours: Int) async throws -> [TimelineSegment] { try await base.timeline(vehicleID: vehicleID, hours: hours) }
    func drive(id: Int) async throws -> DriveDetail { try await base.drive(id: id) }
    func charge(id: Int) async throws -> ChargeDetail { try await base.charge(id: id) }
    func battery(vehicleID: Int) async throws -> BatteryHealth { try await base.battery(vehicleID: vehicleID) }
    func mileage(vehicleID: Int, bucket: MileageBucketSize) async throws -> [MileageBucket] { try await base.mileage(vehicleID: vehicleID, bucket: bucket) }
    func firmware(vehicleID: Int) async throws -> [FirmwareUpdate] { try await base.firmware(vehicleID: vehicleID) }
    func places(vehicleID: Int) async throws -> [Place] { try await base.places(vehicleID: vehicleID) }
}
