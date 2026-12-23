import Synchronization
import XCTest
@testable import Volta

@MainActor final class BilledChargesTests: XCTestCase {
    private let noon = Date(timeIntervalSince1970: 1_800_000_000)
    private let all = DateRange(from: nil, to: nil)

    private func bill(_ id: String, at minutes: Double, lasting: Double? = 20) -> BilledCharge {
        let start = noon.addingTimeInterval(minutes * 60)
        return BilledCharge(id: id, site: "Fremont, CA", startedAt: start, endedAt: lasting.map { start.addingTimeInterval($0 * 60) },
                            billedEnergyKwh: 30, currency: "USD", totalDue: 12)
    }

    private func recorded(_ id: Int, at minutes: Double, lasting: Double, open: Bool = false) -> ChargeSummary {
        var charge = ChargeSummary.skeleton(0)
        charge.id = id
        charge.start = noon.addingTimeInterval(minutes * 60)
        charge.end = open ? nil : charge.start.addingTimeInterval(lasting * 60)
        charge.durationMin = lasting
        return charge
    }

    private let none: HistoryFeed<ChargeSummary>.Fetch = { _, _ in Page(items: [], nextCursor: nil) }

    private func ids(_ entries: [ChargeEntry]) -> [String] { entries.map(\.id) }

    func testABillForARecordedChargeIsNotListedTwice() {
        let charges = [recorded(1, at: 0, lasting: 25), recorded(2, at: 200, lasting: 30, open: true)]
        let bills = [
            bill("same", at: 1), bill("early", at: -5, lasting: 10), bill("late", at: 24),
            bill("point", at: 10, lasting: nil), bill("open", at: 210),
            bill("before", at: -30), bill("after", at: 26), bill("afterOpen", at: 300),
        ]
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: charges, hasMore: false, range: all)),
                       ["billed.before", "billed.after", "billed.afterOpen"])
    }

    func testOlderBillsWaitForTheRecordedPagesTheyMayBelongTo() {
        let charges = [recorded(1, at: 500, lasting: 20), recorded(2, at: 100, lasting: 20)]
        let bills = [bill("new", at: 300), bill("old", at: 0)]
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: charges, hasMore: true, range: all)), ["billed.new"])
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: charges, hasMore: false, range: all)), ["billed.new", "billed.old"])
        XCTAssertTrue(ChargeEntry.unrecorded(bills, recorded: [], hasMore: true, range: all).isEmpty)
    }

    func testRangeAndMissingStartsAreRespected() {
        let range = DateRange(from: noon, to: noon.addingTimeInterval(3600))
        var undated = bill("undated", at: 10); undated.startedAt = nil
        // The end is exclusive, as in the recorded list.
        let bills = [bill("late", at: 60), bill("in", at: 30), bill("early", at: -1), undated]
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: [], hasMore: false, range: range)), ["billed.in"])
    }

    func testARecordedChargeCrossingTheRangesEdgeHidesItsBill() async {
        let range = DateRange(from: noon, to: noon.addingTimeInterval(3600))
        // Recorded 11:59 to 12:30 and 13:01 to 13:20, so in neither case inside the range.
        let around = [recorded(1, at: -1, lasting: 31), recorded(2, at: 61, lasting: 19)]
        let bills = [bill("evening", at: 0), bill("joinedLate", at: 58), bill("missed", at: 35, lasting: 10)]
        let model = BilledChargesModel(), asked = Mutex<[DateRange]>([])
        await model.load(key: HistoryLoadKey(range: .today, vehicleID: 1), range: range, now: noon,
                         fetch: { _ in Page(items: bills, nextCursor: nil) }, charges: { edge, _ in
            asked.withLock { $0.append(edge) }
            return Page(items: around.filter { $0.start >= edge.from! && $0.start < edge.to! }, nextCursor: nil)
        })
        XCTAssertEqual(asked.withLock { $0 }, BilledChargesModel.edges(of: range))
        XCTAssertEqual(ids(ChargeEntry.unrecorded(model.sessions, recorded: [], nearby: model.nearby, hasMore: false, range: range)), ["billed.missed"])
        XCTAssertTrue(BilledChargesModel.edges(of: all).isEmpty)
    }

    func testABillWithoutAStartDoesNotEndPaging() async {
        var undated = bill("undated", at: 0); undated.startedAt = nil
        let pages = [undated, bill("older", at: -10)]
        let model = BilledChargesModel()
        await model.load(key: HistoryLoadKey(range: .thirtyDays, vehicleID: 1), range: DateRange(from: noon.addingTimeInterval(-3600), to: nil), now: noon,
                         fetch: { cursor in cursor == nil ? Page(items: [pages[0]], nextCursor: "1") : Page(items: [pages[1]], nextCursor: nil) }, charges: none)
        XCTAssertEqual(model.sessions.map(\.id), ["undated", "older"])
    }

    func testBillsAreJudgedOnlyAgainstDatesTheirEvidenceCovers() async {
        let model = BilledChargesModel(), key = HistoryLoadKey(range: .sevenDays, vehicleID: 1), bills = [bill("a", at: 165)]
        func since(_ minutes: Double) -> DateRange { DateRange(from: noon.addingTimeInterval(minutes * 60), to: nil) }
        XCTAssertNil(model.judged(AnyHashable(key), range: since(0)))
        await model.load(key: key, range: since(0), now: noon, fetch: { _ in Page(items: bills, nextCursor: nil) }, charges: none)
        XCTAssertEqual(model.judged(AnyHashable(key), range: since(0)), since(0))
        XCTAssertEqual(model.judged(AnyHashable(key), range: since(60)), since(60))
        // The list was refreshed 2.5 hours on, and its bills failed to load: a
        // charge recorded from 2:00 to 3:00 is now in neither list nor evidence.
        await model.load(key: key, range: since(150), now: noon, fetch: { _ in throw VoltaError.notFound }, charges: none)
        XCTAssertNil(model.judged(AnyHashable(key), range: since(150)))
        await model.load(key: key, range: since(150), now: noon, fetch: { _ in Page(items: bills, nextCursor: nil) }, charges: none)
        XCTAssertEqual(model.judged(AnyHashable(key), range: since(150)), since(150))
        XCTAssertNil(model.judged(AnyHashable(HistoryLoadKey(range: .sevenDays, vehicleID: 2)), range: since(150)))
        XCTAssertNil(model.judged(AnyHashable(key), range: all))
        XCTAssertNil(model.judged(nil, range: since(150)))
    }

    /// The list failed to refresh for three days while its bills loaded.
    func testAStaleListIsNotJudgedAgainstNewerBills() async {
        let day = 1440.0, key = HistoryLoadKey(range: .thirtyDays, vehicleID: 1)
        func since(_ minutes: Double) -> DateRange { DateRange(from: noon.addingTimeInterval(minutes * 60), to: nil) }
        // Recorded from a minute before the list's range, so it was never in the list
        // and starts too early for the newer bills' evidence.
        let crossing = recorded(1, at: -1, lasting: 31), loaded = noon.addingTimeInterval(30 * day * 60)
        let bills = [bill("sinceRead", at: 32 * day), bill("whileRead", at: 30 * day - 5), bill("missed", at: 10 * day), bill("crossing", at: 0)]
        let model = BilledChargesModel()
        await model.load(key: key, range: since(3 * day), now: loaded.addingTimeInterval(3 * day * 60), fetch: { _ in Page(items: bills, nextCursor: nil) },
                         charges: { edge, _ in Page(items: [crossing].filter { $0.start >= edge.from! }, nextCursor: nil) })
        XCTAssertTrue(model.nearby.isEmpty)
        let judged = model.judged(AnyHashable(key), range: since(0))
        XCTAssertEqual(judged, since(3 * day))
        XCTAssertEqual(ids(ChargeEntry.unrecorded(model.sessions, recorded: [], nearby: model.nearby, hasMore: false, range: judged ?? all, asOf: loaded)),
                       ["billed.missed"])
        // Every range has the second problem, also one whose start never moves.
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: [crossing], hasMore: false, range: all, asOf: loaded)), ["billed.missed"])
    }

    func testABillThatMovesBetweenPagesIsKeptOnce() async {
        let first = [bill("moved", at: 100), bill("b", at: 50)], second = [bill("moved", at: 10), bill("c", at: 0)]
        let model = BilledChargesModel()
        await model.load(key: HistoryLoadKey(range: .all, vehicleID: 1), range: all, now: noon,
                         fetch: { cursor in cursor == nil ? Page(items: first, nextCursor: "1") : Page(items: second, nextCursor: nil) }, charges: none)
        XCTAssertEqual(model.sessions, [first[1]] + second)
    }

    func testEntriesAreNewestFirst() {
        let missed = ChargeEntry.unrecorded([bill("b", at: 100)], recorded: [], hasMore: false, range: all)
        let charges = [recorded(1, at: 200, lasting: 10), recorded(2, at: 0, lasting: 10)]
        XCTAssertEqual(ids(ChargeEntry.merge(charges, missed)), ["charge.1", "billed.b", "charge.2"])
        XCTAssertEqual(ids(ChargeEntry.merge(charges, [])), ["charge.1", "charge.2"])
    }

    func testFilterSearchAndPrice() {
        var charge = bill("a", at: 0)
        XCTAssertEqual(ChargeFilter.allCases.filter { $0.matches(charge) }, [.all, .supercharger])
        XCTAssertTrue(charge.matches(query: "")); XCTAssertTrue(charge.matches(query: "fremont")); XCTAssertFalse(charge.matches(query: "Palo"))
        XCTAssertEqual(charge.price?.amount, 12)
        // Without a currency the amount means nothing.
        charge.currency = nil
        XCTAssertNil(charge.price)
    }

    func testReadsTheServersContract() async throws {
        let json = #"{"items":[{"id":"9223372036854775807","source":"tesla_billed","site":null,"countryCode":"US","startedAt":"2026-09-01T18:43:45.000Z","endedAt":null,"unlatchedAt":null,"billingType":"IMMEDIATE","billedEnergyKwh":40.5,"currency":"USD","totalDue":18.4,"netDue":18.4,"fees":[],"invoiceCount":1}],"nextCursor":"next"}"#
        StubProtocol.handler.withLock { $0 = { request in
            XCTAssertEqual(request.url?.path, "/v1/vehicles/1/tesla-charging-sessions")
            XCTAssertEqual(request.url?.query, "limit=50&cursor=abc")
            return (200, Data(json.utf8))
        } }
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [StubProtocol.self]
        let api = APIDataSource(baseURL: URL(string: "https://volta.example")!, token: "synthetic", session: URLSession(configuration: config))
        let page = try await api.billedCharges(vehicleID: 1, cursor: "abc")
        XCTAssertEqual(page.nextCursor, "next")
        XCTAssertEqual(page.items.first?.id, "9223372036854775807")
        XCTAssertEqual(page.items.first?.price?.amount, 18.4)
        XCTAssertNil(page.items.first?.site)
    }

    func testLoadingStopsPastTheRangeAndIsNotRepeatedWithinAMinute() async {
        let model = BilledChargesModel(), key = HistoryLoadKey(range: .thirtyDays, vehicleID: 1)
        let calls = Mutex<[String?]>([])
        let pages = [bill("a", at: 0), bill("b", at: -100), bill("c", at: -200)]
        let fetch: BilledChargesModel.Fetch = { cursor in
            calls.withLock { $0.append(cursor) }
            let index = cursor.flatMap(Int.init) ?? 0
            return Page(items: [pages[index]], nextCursor: String(index + 1))
        }
        let range = DateRange(from: noon.addingTimeInterval(-50 * 60), to: nil)
        await model.loadIfNeeded(key: key, range: range, now: noon, fetch: fetch, charges: none)
        XCTAssertEqual(calls.withLock { $0 }, [nil, "1"])
        await model.loadIfNeeded(key: key, range: range, now: noon.addingTimeInterval(59), fetch: fetch, charges: none)
        XCTAssertEqual(calls.withLock { $0 }.count, 2)
        await model.loadIfNeeded(key: key, range: range, now: noon.addingTimeInterval(60), fetch: fetch, charges: none)
        XCTAssertEqual(calls.withLock { $0 }.count, 4)
        await model.loadIfNeeded(key: HistoryLoadKey(range: .all, vehicleID: 1), range: range, now: noon.addingTimeInterval(61), fetch: fetch, charges: none)
        XCTAssertEqual(calls.withLock { $0 }.count, 6)
    }

    func testAFailureKeepsWhatWasReadAndForWhichList() async {
        let model = BilledChargesModel(), bills = [bill("a", at: 0)]
        let works: BilledChargesModel.Fetch = { _ in Page(items: bills, nextCursor: nil) }
        let fails: BilledChargesModel.Fetch = { _ in throw VoltaError.notFound }
        let mine = HistoryLoadKey(range: .thirtyDays, vehicleID: 1)
        await model.load(key: mine, range: all, now: noon, fetch: works, charges: none)
        await model.load(key: mine, range: all, now: noon, fetch: fails, charges: none)
        XCTAssertEqual(model.sessions, bills)
        // The failed read is tried again at once, not after a minute.
        await model.loadIfNeeded(key: mine, range: all, now: noon, fetch: { _ in Page(items: [], nextCursor: nil) }, charges: none)
        XCTAssertTrue(model.sessions.isEmpty)
        // Bills stay tied to the list they were read for, so another car's list never shows them.
        await model.load(key: mine, range: all, now: noon, fetch: works, charges: none)
        await model.load(key: HistoryLoadKey(range: .thirtyDays, vehicleID: 2), range: all, now: noon, fetch: fails, charges: none)
        XCTAssertEqual(model.key, mine)
        // Without the recorded sessions around the range nothing can be judged.
        let other = HistoryLoadKey(range: .today, vehicleID: 1)
        await model.load(key: other, range: DateRange(from: noon, to: nil), now: noon, fetch: works, charges: { _, _ in throw VoltaError.notFound })
        XCTAssertEqual(model.key, mine)
        await model.load(key: other, range: DateRange(from: noon, to: nil), now: noon, fetch: works, charges: none)
        XCTAssertEqual(model.key, other)
    }

    func testDemoListsTheMissedChargeOnly() async throws {
        let source = MockDataSource()
        let charges = try await source.charges(vehicleID: MockDataSource.vehicleID, range: all, cursor: nil).items
        let bills = try await source.billedCharges(vehicleID: MockDataSource.vehicleID, cursor: nil).items
        XCTAssertEqual(bills.count, 2)
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: charges, hasMore: false, range: all)), ["billed.9002"])
    }
}
