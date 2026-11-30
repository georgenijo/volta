import Foundation

/// How the battery is kept: the state of charge the car sits at while parked,
/// and the levels it is charged to and from. Built only from recorded idle stops
/// and charging sessions; nothing is measured here that the server didn't record.
///
/// Parked time comes from idle stops (parked, not charging, longer than the
/// server's 10-minute minimum). A stop's level is a straight line from its start
/// level at its start to its end level at its end (now, while still parked), and
/// the part of the stop inside the window `[from, now]` is shared among the bands
/// that part of the line passes through. A stop with one valid level holds it; a
/// stop with none counts as unknown time, never as any band.
///
/// A stop or session that appears twice (a pager can return a page again before
/// it stops) is counted once, by id.
///
/// Charge figures come from sessions that completed inside the window (start at
/// or after `from`, end between start and `now`). A level outside 0…100 is
/// treated as not recorded. Each figure counts only the sessions that recorded
/// the level it needs, and says how many did. The usual charge limit is the
/// median end level of AC sessions: a DC fast session ends where the driver
/// unplugs, not at the car's limit.
struct BatteryCare: Equatable, Sendable {
    /// Band edges in percent, low to high. Each band is `[lower, upper)`; the
    /// top band also takes 100.
    static let bandEdges: [Int] = [0, 20, 50, 80, 90, 100]
    /// A session that starts below this level counts as a low plug-in, and the
    /// lowest band ends here.
    static let lowLevel = 20
    /// The band at or above this level counts as "high".
    static let highLevel = 90
    /// The server's shortest idle stop, in minutes (`minMinutes`).
    static let shortestStopMinutes = 10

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
    /// Parked time with no valid level: left out of the shares.
    var unknownMinutes: Double
    /// Sessions completed in the window, with or without levels.
    var sessions: Int
    /// Of those, DC fast sessions.
    var fastSessions: Int
    /// Sessions with a valid start level, and with a valid end level.
    var startsRecorded: Int
    var endsRecorded: Int
    /// Valid end levels, 11 bins (0, 10, …, 90, 100).
    var chargeTo: [LevelBin]
    /// Valid start levels, same bins.
    var plugIn: [LevelBin]
    /// Median valid end level of AC sessions.
    var usualLimit: Double?
    /// AC sessions behind `usualLimit`.
    var acSessions: Int
    /// Median valid start level.
    var usualPlugIn: Double?
    /// Sessions that ended at 100.
    var fullCharges: Int
    /// The latest of those sessions' ends.
    var lastFullCharge: Date?
    /// Sessions that started below `lowLevel`.
    var lowPlugIns: Int
    /// Mean percentage points added, over sessions with both valid levels.
    var averageAdded: Double?
    /// Sessions behind `averageAdded`.
    var addedSessions: Int

    /// Parked time with a known level.
    var knownMinutes: Double { bands.reduce(0) { $0 + $1.minutes } }
    /// Share of known parked time at or above `highLevel`. Nil with no known time.
    var highShare: Double? { share { $0.lower >= Self.highLevel } }
    /// Share of known parked time below `lowLevel`.
    var lowShare: Double? { share { $0.upper <= Self.lowLevel } }
    /// Share of a band in known parked time. Nil with no known time.
    func share(of band: Band) -> Double? { share { $0.id == band.id } }
    /// Whether any parked time was recorded, with or without a level.
    var hasParkedTime: Bool { knownMinutes > 0 || unknownMinutes > 0 }
    /// Nothing recorded at all: no parked time and no completed session.
    var isEmpty: Bool { !hasParkedTime && sessions == 0 }

    private func share(_ include: (Band) -> Bool) -> Double? {
        let total = knownMinutes
        guard total > 0 else { return nil }
        return bands.filter(include).reduce(0) { $0 + $1.minutes } / total
    }

    /// A recorded level, or nil when it is missing or outside 0…100.
    static func valid(_ level: Int?) -> Int? {
        guard let level, (0...100).contains(level) else { return nil }
        return level
    }

    init(idles: [IdleSummary], charges: [ChargeSummary], from: Date?, now: Date) {
        let idles = Self.unique(idles), charges = Self.unique(charges)
        var minutes = Array(repeating: 0.0, count: Self.bandEdges.count - 1)
        var unknown = 0.0
        for stop in idles {
            // The stop's own line runs from its start to its end; only the
            // allocation interval is clipped to the window.
            let start = stop.start, end = stop.end ?? now
            guard end > start else { continue }
            let lo = max(start, from ?? start), hi = min(end, now)
            guard hi > lo else { continue }
            let clipped = hi.timeIntervalSince(lo) / 60
            let a = Self.valid(stop.startBatteryLevel).map(Double.init), b = Self.valid(stop.endBatteryLevel).map(Double.init)
            guard let first = a ?? b, let last = b ?? a else { unknown += clipped; continue }
            let span = end.timeIntervalSince(start)
            func level(_ t: Date) -> Double { first + (last - first) * t.timeIntervalSince(start) / span }
            Self.allocate(from: level(lo), to: level(hi), minutes: clipped, into: &minutes)
        }
        bands = (0..<minutes.count).map { Band(lower: Self.bandEdges[$0], upper: Self.bandEdges[$0 + 1], minutes: minutes[$0]) }
        unknownMinutes = unknown

        let done = charges.filter { c in
            guard let end = c.end else { return false }
            return c.start >= (from ?? c.start) && end >= c.start && end <= now
        }
        sessions = done.count
        fastSessions = done.filter(\.fastCharger).count
        let starts = done.compactMap { Self.valid($0.startBatteryLevel) }
        let ends = done.compactMap { Self.valid($0.endBatteryLevel) }
        startsRecorded = starts.count
        endsRecorded = ends.count
        chargeTo = Self.bins(ends)
        plugIn = Self.bins(starts)
        let ac = done.filter { !$0.fastCharger }.compactMap { Self.valid($0.endBatteryLevel) }
        acSessions = ac.count
        usualLimit = Self.median(ac)
        usualPlugIn = Self.median(starts)
        let full = done.filter { Self.valid($0.endBatteryLevel) == 100 }
        fullCharges = full.count
        lastFullCharge = full.compactMap(\.end).max()
        lowPlugIns = starts.filter { $0 < Self.lowLevel }.count
        let added = done.compactMap { c -> Double? in
            guard let s = Self.valid(c.startBatteryLevel), let e = Self.valid(c.endBatteryLevel), e >= s else { return nil }
            return Double(e - s)
        }
        addedSessions = added.count
        averageAdded = added.isEmpty ? nil : added.reduce(0, +) / Double(added.count)
    }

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

    /// Valid levels (0…100) into 11 bins.
    static func bins(_ levels: [Int]) -> [LevelBin] {
        var counts = Array(repeating: 0, count: 11)
        for level in levels.compactMap(valid) { counts[level / 10] += 1 }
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

    /// "8 of 12 sessions recorded an end level." when only some did; nil when all did.
    static func coverage(_ recorded: Int, of total: Int, level: String) -> String? {
        recorded < total ? "\(recorded) of \(total) sessions recorded \(level)." : nil
    }

    /// The first of each id, in order.
    static func unique<T: Identifiable>(_ items: [T]) -> [T] {
        var seen = Set<T.ID>()
        return items.filter { seen.insert($0.id).inserted }
    }

    static func median(_ values: [Int]) -> Double? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted(), mid = sorted.count / 2
        return sorted.count % 2 == 1 ? Double(sorted[mid]) : Double(sorted[mid - 1] + sorted[mid]) / 2
    }

    /// The window's stops plus the newest stop that began before `from`, which
    /// may still run into the window (the endpoint filters stops by start).
    static func stops(_ inWindow: [IdleSummary], earlier: IdleSummary?) -> [IdleSummary] {
        guard let earlier, !inWindow.contains(where: { $0.id == earlier.id }) else { return inWindow }
        return inWindow + [earlier]
    }
}
