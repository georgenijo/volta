import Foundation

/// How the battery is kept: the state of charge the car sits at while parked,
/// and the levels it is charged to and from. Built only from recorded idle stops
/// and charging sessions; nothing is measured here that the server didn't record.
///
/// Parked time comes from idle stops (parked, not charging). A stop's level is
/// taken as a straight line from its start level to its end level, and the stop's
/// time is shared among the bands that line passes through. A stop with one
/// recorded level holds that level; a stop with none counts as unknown time,
/// never as any band. Stops are clipped to the window `[from, now]`.
///
/// Charge levels come from completed sessions that started inside the window.
/// The usual charge limit is the median end level of AC sessions only: a DC fast
/// session ends where the driver unplugs, not at the car's limit.
struct BatteryCare: Equatable, Sendable {
    /// Band edges in percent, low to high. Each band is `[lower, upper)`; the
    /// top band also takes 100.
    static let bandEdges: [Int] = [0, 20, 50, 80, 90, 100]
    /// A session that starts below this level counts as a low plug-in, and the
    /// lowest band ends here.
    static let lowLevel = 20
    /// The band at or above this level counts as "high".
    static let highLevel = 90

    struct Band: Identifiable, Equatable, Sendable {
        var lower: Int
        var upper: Int
        var minutes: Double
        var id: Int { lower }
        /// "Below 20%", "20–50%", "90–100%".
        var label: String { lower == 0 ? "Below \(upper)%" : "\(lower)–\(upper)%" }
    }

    /// Sessions whose level fell in `lower…lower+9`; 100 is a bin of its own.
    struct LevelBin: Identifiable, Equatable, Sendable {
        var lower: Int
        var sessions: Int
        var id: Int { lower }
        var label: String { lower == 100 ? "100" : "\(lower)s" }
    }

    /// Parked time per band, every band present (zero when nothing sat there).
    var bands: [Band]
    /// Parked time with no recorded level: left out of the shares.
    var unknownMinutes: Double
    /// End levels of completed sessions, 11 bins (0, 10, …, 90, 100).
    var chargeTo: [LevelBin]
    /// Start levels of completed sessions, same bins.
    var plugIn: [LevelBin]
    /// Median end level of completed AC sessions.
    var usualLimit: Double?
    /// AC sessions behind `usualLimit`.
    var acSessions: Int
    /// Median start level of completed sessions.
    var usualPlugIn: Double?
    /// Completed sessions with an end level of 100.
    var fullCharges: Int
    /// The latest of those sessions' ends.
    var lastFullCharge: Date?
    /// Completed sessions that started below `lowLevel`.
    var lowPlugIns: Int
    /// Mean percentage points added, over sessions with both levels.
    var averageAdded: Double?
    /// Completed sessions with at least one recorded level.
    var sessions: Int
    /// Of those, DC fast sessions.
    var fastSessions: Int

    /// Parked time with a known level.
    var knownMinutes: Double { bands.reduce(0) { $0 + $1.minutes } }
    /// Share of known parked time at or above `highLevel`. Nil with no known time.
    var highShare: Double? { share { $0.lower >= Self.highLevel } }
    /// Share of known parked time below `lowLevel`.
    var lowShare: Double? { share { $0.upper <= Self.lowLevel } }
    /// Nothing to show: no parked level and no session level.
    var isEmpty: Bool { knownMinutes <= 0 && sessions == 0 }

    private func share(_ include: (Band) -> Bool) -> Double? {
        let total = knownMinutes
        guard total > 0 else { return nil }
        return bands.filter(include).reduce(0) { $0 + $1.minutes } / total
    }

    init(idles: [IdleSummary], charges: [ChargeSummary], from: Date?, now: Date) {
        var minutes = Array(repeating: 0.0, count: Self.bandEdges.count - 1)
        var unknown = 0.0
        for stop in idles {
            let end = min(stop.end ?? now, now)
            let start = stop.start
            guard end > start else { continue }
            let lo = max(start, from ?? start), hi = end
            guard hi > lo else { continue }
            let clipped = hi.timeIntervalSince(lo) / 60
            let a = stop.startBatteryLevel.map(Double.init), b = stop.endBatteryLevel.map(Double.init)
            guard let first = a ?? b, let last = b ?? a else { unknown += clipped; continue }
            // Level along the stop's straight line at a moment.
            let span = end.timeIntervalSince(start)
            func level(_ t: Date) -> Double { first + (last - first) * t.timeIntervalSince(start) / span }
            Self.allocate(from: Self.clamp(level(lo)), to: Self.clamp(level(hi)), minutes: clipped, into: &minutes)
        }
        bands = (0..<minutes.count).map { Band(lower: Self.bandEdges[$0], upper: Self.bandEdges[$0 + 1], minutes: minutes[$0]) }
        unknownMinutes = unknown

        let done = charges.filter { c in
            c.end != nil && c.start >= (from ?? c.start) && c.start <= now
                && (c.startBatteryLevel != nil || c.endBatteryLevel != nil)
        }
        sessions = done.count
        fastSessions = done.filter(\.fastCharger).count
        chargeTo = Self.bins(done.compactMap(\.endBatteryLevel))
        plugIn = Self.bins(done.compactMap(\.startBatteryLevel))
        let ac = done.filter { !$0.fastCharger }.compactMap(\.endBatteryLevel)
        acSessions = ac.count
        usualLimit = Self.median(ac)
        usualPlugIn = Self.median(done.compactMap(\.startBatteryLevel))
        let full = done.filter { ($0.endBatteryLevel ?? 0) >= 100 }
        fullCharges = full.count
        lastFullCharge = full.compactMap(\.end).max()
        lowPlugIns = done.filter { ($0.startBatteryLevel ?? Self.lowLevel) < Self.lowLevel }.count
        let added = done.compactMap { c -> Double? in
            guard let s = c.startBatteryLevel, let e = c.endBatteryLevel, e >= s else { return nil }
            return Double(e - s)
        }
        averageAdded = added.isEmpty ? nil : added.reduce(0, +) / Double(added.count)
    }

    static func clamp(_ level: Double) -> Double { min(100, max(0, level)) }

    /// Shares `minutes` among the bands a straight line from `a` to `b` crosses,
    /// in proportion to the length of the line inside each band.
    static func allocate(from a: Double, to b: Double, minutes: Double, into out: inout [Double]) {
        let lo = min(a, b), hi = max(a, b)
        guard hi - lo > 1e-9 else { out[band(containing: lo)] += minutes; return }
        for i in 0..<out.count {
            let overlap = min(hi, Double(bandEdges[i + 1])) - max(lo, Double(bandEdges[i]))
            if overlap > 0 { out[i] += minutes * overlap / (hi - lo) }
        }
    }

    /// The band index for a level: `[lower, upper)`, with 100 in the top band.
    static func band(containing level: Double) -> Int {
        for i in 0..<(bandEdges.count - 1) where level < Double(bandEdges[i + 1]) { return i }
        return bandEdges.count - 2
    }

    static func bins(_ levels: [Int]) -> [LevelBin] {
        var counts = Array(repeating: 0, count: 11)
        for level in levels { counts[min(10, max(0, level) / 10)] += 1 }
        return counts.enumerated().map { LevelBin(lower: $0.offset * 10, sessions: $0.element) }
    }

    /// The bins from the lowest to the highest with a session, empty ones
    /// between kept so the chart's axis stays even. Empty when no bin has one.
    static func occupiedSpan(_ bins: [LevelBin]) -> [LevelBin] {
        guard let first = bins.firstIndex(where: { $0.sessions > 0 }),
              let last = bins.lastIndex(where: { $0.sessions > 0 }) else { return [] }
        return Array(bins[first...last])
    }

    /// Parked time in words: "40 min", "17 h", "12.5 days" (days from 48 h).
    static func parkedTime(_ minutes: Double) -> String {
        let m = max(0, minutes)
        if m < 60 { return "\(Int(m.rounded())) min" }
        if m < 48 * 60 { return "\(Int((m / 60).rounded())) h" }
        return "\(VoltaFormat.number(m / 1440, digits: 1)) days"
    }

    static func median(_ values: [Int]) -> Double? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted(), mid = sorted.count / 2
        return sorted.count % 2 == 1 ? Double(sorted[mid]) : Double(sorted[mid - 1] + sorted[mid]) / 2
    }
}
