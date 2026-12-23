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
        let bills = [bill("late", at: 61), bill("in", at: 30), bill("early", at: -1), undated]
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: [], hasMore: false, range: range)), ["billed.in"])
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
        await model.loadIfNeeded(key: key, range: range, now: noon, fetch: fetch)
        XCTAssertEqual(calls.withLock { $0 }, [nil, "1"])
        await model.loadIfNeeded(key: key, range: range, now: noon.addingTimeInterval(59), fetch: fetch)
        XCTAssertEqual(calls.withLock { $0 }.count, 2)
        await model.loadIfNeeded(key: key, range: range, now: noon.addingTimeInterval(60), fetch: fetch)
        XCTAssertEqual(calls.withLock { $0 }.count, 4)
        await model.loadIfNeeded(key: HistoryLoadKey(range: .all, vehicleID: 1), range: range, now: noon.addingTimeInterval(61), fetch: fetch)
        XCTAssertEqual(calls.withLock { $0 }.count, 6)
    }

    func testAFailureKeepsThisCarsBillsAndNeverShowsAnothers() async {
        let model = BilledChargesModel(), bills = [bill("a", at: 0)]
        let works: BilledChargesModel.Fetch = { _ in Page(items: bills, nextCursor: nil) }
        let fails: BilledChargesModel.Fetch = { _ in throw VoltaError.notFound }
        let mine = HistoryLoadKey(range: .thirtyDays, vehicleID: 1)
        await model.load(key: mine, range: all, now: noon, fetch: works)
        await model.load(key: mine, range: all, now: noon, fetch: fails)
        XCTAssertEqual(model.sessions, bills)
        // The failed read is tried again at once, not after a minute.
        await model.loadIfNeeded(key: mine, range: all, now: noon, fetch: { _ in Page(items: [], nextCursor: nil) })
        XCTAssertTrue(model.sessions.isEmpty)
        await model.load(key: mine, range: all, now: noon, fetch: works)
        await model.load(key: HistoryLoadKey(range: .thirtyDays, vehicleID: 2), range: all, now: noon, fetch: fails)
        XCTAssertTrue(model.sessions.isEmpty)
    }

    func testDemoListsTheMissedChargeOnly() async throws {
        let source = MockDataSource()
        let charges = try await source.charges(vehicleID: MockDataSource.vehicleID, range: all, cursor: nil).items
        let bills = try await source.billedCharges(vehicleID: MockDataSource.vehicleID, cursor: nil).items
        XCTAssertEqual(bills.count, 2)
        XCTAssertEqual(ids(ChargeEntry.unrecorded(bills, recorded: charges, hasMore: false, range: all)), ["billed.9002"])
    }
}
