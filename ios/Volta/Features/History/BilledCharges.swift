import Observation
import SwiftUI

/// One row of the Charging list: a session Volta recorded, or one it missed
/// that Tesla billed.
enum ChargeEntry: Identifiable, Hashable {
    case recorded(ChargeSummary)
    case billed(BilledCharge, start: Date)

    var id: String {
        switch self {
        case .recorded(let charge): "charge.\(charge.id)"
        case .billed(let charge, _): "billed.\(charge.id)"
        }
    }

    var start: Date {
        switch self {
        case .recorded(let charge): charge.start
        case .billed(_, let start): start
        }
    }

    /// Newest first, like the recorded list.
    static func merge(_ recorded: [ChargeSummary], _ billed: [ChargeEntry]) -> [ChargeEntry] {
        let entries = recorded.map(ChargeEntry.recorded)
        return billed.isEmpty ? entries : (entries + billed).sorted { $0.start > $1.start }
    }

    /// Billed sessions with no recorded counterpart. Tesla's bills are the only
    /// trace of a charge made while the server was offline; any other billed
    /// session is already in the list, so overlapping one hides it.
    ///
    /// `nearby` holds recorded sessions just outside the range, so a charge that
    /// crosses its edge still hides its bill.
    ///
    /// While older recorded pages are still to load, only bills newer than the
    /// oldest loaded session are judged: an earlier one may have a counterpart
    /// on the next page. Likewise a bill that ran past `asOf`, when the recorded
    /// list was read, may have a counterpart that list is too old to hold.
    static func unrecorded(_ billed: [BilledCharge], recorded: [ChargeSummary], nearby: [ChargeSummary] = [],
                           hasMore: Bool, range: DateRange, asOf: Date = .distantFuture) -> [ChargeEntry] {
        let oldest = hasMore ? recorded.map(\.start).min() ?? .distantFuture : .distantPast
        return billed.compactMap { bill in
            guard let start = bill.startedAt, start > oldest,
                  range.from.map({ start >= $0 }) ?? true, range.to.map({ start < $0 }) ?? true else { return nil }
            let end = max(start, bill.endedAt ?? start)
            guard end < asOf else { return nil }
            let known = (recorded + nearby).contains { charge in
                // An open session counts for as long as it has run so far.
                let recordedEnd = charge.end ?? charge.start.addingTimeInterval(charge.durationMin * 60)
                return charge.start <= end && recordedEnd >= start
            }
            return known ? nil : .billed(bill, start: start)
        }
    }
}

extension ChargeFilter {
    /// Tesla bills its own network, so its sessions sit with the Superchargers.
    func matches(_ charge: BilledCharge) -> Bool { self == .all || self == .supercharger }
}

extension BilledCharge {
    func matches(query: String) -> Bool { query.isEmpty || (site?.localizedCaseInsensitiveContains(query) ?? false) }
}

/// Tesla-billed sessions for the Charging list. They supplement it: a server
/// without them, or a failed request, leaves the list as it was.
@MainActor @Observable
final class BilledChargesModel {
    typealias Fetch = @Sendable (String?) async throws -> Page<BilledCharge>

    private(set) var sessions: [BilledCharge] = []
    /// Recorded sessions around the range's edges (see `ChargeEntry.unrecorded`).
    private(set) var nearby: [ChargeSummary] = []
    /// The list and dates `sessions` and `nearby` were read for.
    private(set) var key: HistoryLoadKey?
    private var range = DateRange(from: nil, to: nil)
    private var loadedAt: Date?
    private var generation = 0

    /// The dates in which these bills can be judged against a list loaded for
    /// `list`; nil when there are none. A relative range moves with the clock,
    /// and either side can fail to refresh. Where the list starts later than
    /// `nearby` reaches, a recorded charge may be in neither. Where it starts
    /// earlier, only bills from this range's start on have `nearby` before them.
    func judged(_ listKey: AnyHashable?, range list: DateRange) -> DateRange? {
        guard let key, listKey == AnyHashable(key), list.to == range.to else { return nil }
        guard let from = range.from, let listFrom = list.from else { return list.from == range.from ? list : nil }
        guard listFrom <= from.addingTimeInterval(Self.inside) else { return nil }
        return DateRange(from: max(from, listFrom), to: list.to)
    }

    /// How far inside the range's start `nearby` reaches.
    private static let inside: TimeInterval = 3600

    /// Where a recorded session that crosses the range's edge starts: up to two
    /// days before it (and a little inside, as a relative range moves with the
    /// clock), or up to a day after it when recording joined late.
    static func edges(of range: DateRange) -> [DateRange] {
        [range.from.map { DateRange(from: $0.addingTimeInterval(-2 * 86_400), to: $0.addingTimeInterval(inside)) },
         range.to.map { DateRange(from: $0, to: $0.addingTimeInterval(86_400)) }].compactMap { $0 }
    }

    /// At most 500 sessions; the newest come first.
    private static let maxPages = 10

    /// Loads unless this list was read within the last minute.
    func loadIfNeeded(key newKey: HistoryLoadKey, range: DateRange, now: Date = .now, fetch: Fetch,
                      charges: HistoryFeed<ChargeSummary>.Fetch) async {
        if newKey == key, let loadedAt, now.timeIntervalSince(loadedAt) < 60 { return }
        await load(key: newKey, range: range, now: now, fetch: fetch, charges: charges)
    }

    func load(key newKey: HistoryLoadKey, range newRange: DateRange, now: Date = .now, fetch: Fetch,
              charges: HistoryFeed<ChargeSummary>.Fetch) async {
        generation += 1
        let token = generation
        loadedAt = nil
        var found: [BilledCharge] = [], edges: [ChargeSummary] = [], cursor: String?
        do {
            for _ in 0..<Self.maxPages {
                let page = try await fetch(cursor)
                // A bill corrected between two pages can move and come back: keep the later copy.
                let ids = Set(page.items.map(\.id))
                found.removeAll { ids.contains($0.id) }
                found += page.items
                cursor = page.nextCursor
                // A session without a start sorts by its end, so it says nothing about the rest.
                let passed = page.items.last?.startedAt.map { $0 < newRange.from ?? .distantPast } ?? false
                if cursor == nil || passed { break }
            }
            if !found.isEmpty {
                for edge in Self.edges(of: newRange) { edges += try await charges(edge, nil).items }
            }
        } catch { return }
        guard token == generation else { return }
        sessions = found
        nearby = edges
        key = newKey
        range = newRange
        loadedAt = now
    }
}

/// A session known only from Tesla's bill: site, times, billed energy and
/// price. There is no battery level, curve or location to open.
struct BilledChargeRow: View {
    var charge: BilledCharge
    var start: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                VStack(alignment: .leading, spacing: 6.2) {
                    HStack(alignment: .center, spacing: 8.3) {
                        // Hollow: billed, not recorded.
                        Circle().strokeBorder(HistoryTheme.secondary, lineWidth: 1.5).frame(width: 7.7, height: 7.7).frame(width: 16)
                        Text(charge.site ?? "Tesla charging")
                            .font(.system(size: 16, weight: .bold)).foregroundStyle(.voltaTextPrimary)
                            .lineLimit(1).minimumScaleFactor(0.75)
                    }
                    HStack(spacing: 4) {
                        Text(start.historyTime)
                        if let end = charge.endedAt {
                            Text("→").foregroundStyle(HistoryTheme.tertiary)
                            Text(end.historyTime)
                        }
                    }
                    .scaledFont(11).monospacedDigit().foregroundStyle(HistoryTheme.secondary)
                }
                Spacer(minLength: 0)
                VStack(alignment: .trailing, spacing: 1) {
                    Text(charge.billedEnergyKwh.map { VoltaFormat.energy($0) } ?? "—")
                        .font(.system(size: 14.5, weight: .semibold)).monospacedDigit().foregroundStyle(.voltaTextPrimary)
                    Text("billed").scaledFont(11).foregroundStyle(HistoryTheme.secondary)
                }
                .fixedSize()
            }
            Rectangle().fill(HistoryTheme.hairline).frame(height: 1).padding(.top, 14)
            HStack(spacing: 8) {
                if let end = charge.endedAt, end > start {
                    metric("clock", VoltaFormat.duration(end.timeIntervalSince(start) / 60))
                    Circle().fill(HistoryTheme.tertiary).frame(width: 2.5, height: 2.5)
                }
                metric("creditcard.fill", charge.price.map { VoltaFormat.money($0.amount, currency: $0.currency) } ?? "—")
                Spacer(minLength: 8)
                Text("Billed by Tesla").scaledFont(11).foregroundStyle(HistoryTheme.secondary).lineLimit(1)
                ChargerBadge(kind: .supercharger, size: 16)
            }
            .padding(.top, 14)
        }
        .padding(.leading, 14).padding(.trailing, 14.3)
        .padding(.top, 15).padding(.bottom, 12.7)
        .driveSurface(radius: 22)
        .accessibilityElement(children: .combine)
        .accessibilityHint("From Tesla's bill. Volta didn't record this charge.")
    }

    private func metric(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.system(size: 10, weight: .medium))
            Text(text).scaledFont(11).monospacedDigit()
        }
        .foregroundStyle(HistoryTheme.secondary)
        .lineLimit(1).fixedSize()
    }
}
