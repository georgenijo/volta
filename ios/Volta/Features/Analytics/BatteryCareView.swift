import Charts
import SwiftUI

/// Battery care: where the state of charge sits while parked, the levels the car
/// is charged to and plugged in at, over the past year. See `BatteryCare` for
/// how each figure is derived. Recorded habits only, never a wear measurement.
struct BatteryCareView: View {
    struct Snapshot: Sendable {
        var care: BatteryCare
        var isComplete: Bool = true
        /// Every charge page loaded: charging zeros are facts only then.
        var chargesComplete: Bool = true
        /// Every idle page and the stop running into the year loaded: parked
        /// zeros are facts only then.
        var idlesComplete: Bool = true

        var copy: Copy { Copy(care: care, isComplete: isComplete, chargesComplete: chargesComplete, idlesComplete: idlesComplete) }
    }

    @Environment(\.dataSource) private var dataSource
    @Environment(\.vehicleID) private var vehicleID
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var state: Loadable<Snapshot> = .loading

    private var care: BatteryCare? { state.value?.care }
    private var hasContent: Bool { care.map { !$0.isEmpty } ?? false }

    var body: some View {
        ScreenKit.Page(scroll: "battery-care", splits: hasContent) {
            LoadableContent(state: state, retry: load, errorTitle: "Couldn't load battery history") { snapshot in
                if !snapshot.isComplete {
                    InlineBanner(systemImage: "exclamationmark.triangle",
                                 message: "Partial history: not every stop or session from the past year could be loaded.",
                                 tint: ScreenKit.amber)
                }
                if snapshot.care.isEmpty {
                    EmptyState(systemImage: "battery.75percent", title: snapshot.copy.emptyTitle,
                               message: snapshot.copy.emptyMessage)
                        .padding(.top, 60)
                } else {
                    parked(snapshot.care, snapshot.copy)
                    chargeTo(snapshot.care, snapshot.copy)
                }
            }
        } secondary: {
            if hasContent, let snapshot = state.value {
                plugIn(snapshot.care, snapshot.copy)
                sessions(snapshot.care, snapshot.copy)
                Text("Lithium-ion cells age a little faster when they sit full or nearly empty for long stretches. These figures are your recorded habits, not a measurement of battery wear; Battery health tracks the estimated capacity.")
                    .font(.footnote).foregroundStyle(ScreenKit.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 4)
            }
        }
        .screenKitPage("Battery care", screen: "battery-care")
        .task(id: vehicleID) { await load() }
    }

    // MARK: Parked

    @ViewBuilder
    private func parked(_ care: BatteryCare, _ copy: Copy) -> some View {
        Card(padding: 20) {
            VStack(alignment: .leading, spacing: 14) {
                SectionLabel("Parked at \(BatteryCare.highLevel)% or more", trailing: "12 months")
                if let high = care.highShare {
                    ScreenKit.Numeral(value: VoltaFormat.number(high * 100, digits: 0), unit: "%", size: 48)
                    Text(copy.parkedSummary)
                        .font(.subheadline).foregroundStyle(ScreenKit.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Chart(care.bands) { band in
                        BarMark(x: .value("Hours", band.minutes / 60), y: .value("Level", band.label))
                            // Blue is the battery at rest; amber marks the ends of the range.
                            .foregroundStyle(isEdge(band) ? ScreenKit.amber : ScreenKit.blue)
                            .clipShape(.rect(cornerRadius: 3))
                            .annotation(position: .trailing, spacing: 4) {
                                Text(copy.shareText(band))
                                    .font(.caption2.weight(.semibold)).foregroundStyle(ScreenKit.secondary)
                            }
                            .accessibilityLabel(band.label)
                            .accessibilityValue(copy.bandAccessibilityValue(band))
                    }
                    // Highest band on top, like the gauge it describes.
                    .chartYScale(domain: care.bands.reversed().map(\.label))
                    .chartXAxis(.hidden)
                    .chartYAxis {
                        AxisMarks(position: .leading) { _ in
                            AxisValueLabel().foregroundStyle(ScreenKit.secondary).font(.caption2)
                        }
                    }
                    .frame(height: 170)
                    if let lowShareLine = copy.lowShareLine {
                        Text(lowShareLine)
                            .font(.footnote).foregroundStyle(ScreenKit.secondary)
                    }
                } else {
                    Text(copy.noParkedLevelLine)
                        .font(.subheadline).foregroundStyle(ScreenKit.secondary)
                }
                if let unknownLine = copy.unknownLine {
                    Text(unknownLine)
                        .font(.caption2).foregroundStyle(ScreenKit.tertiary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .voltaFocusIn(0)
    }

    private func isEdge(_ band: BatteryCare.Band) -> Bool {
        band.lower >= BatteryCare.highLevel || band.upper <= BatteryCare.lowLevel
    }

    // MARK: Charging levels

    @ViewBuilder
    private func chargeTo(_ care: BatteryCare, _ copy: Copy) -> some View {
        Card(padding: 20) {
            VStack(alignment: .leading, spacing: 14) {
                SectionLabel("Usual charge limit", trailing: copy.limitTrailing)
                if let limit = care.usualLimit {
                    ScreenKit.Numeral(value: VoltaFormat.number(limit, digits: limit.rounded() == limit ? 0 : 1), unit: "%", size: 48)
                    Text(copy.limitSummary)
                        .font(.subheadline).foregroundStyle(ScreenKit.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    Text(copy.noLimitLine)
                        .font(.subheadline).foregroundStyle(ScreenKit.secondary)
                }
                levelChart(BatteryCare.occupiedSpan(care.chargeTo), tint: ScreenKit.green, title: "Charged to")
                Text(copy.fullChargeLine)
                    .font(.footnote).foregroundStyle(ScreenKit.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .voltaFocusIn(1)
    }

    @ViewBuilder
    private func plugIn(_ care: BatteryCare, _ copy: Copy) -> some View {
        Card(padding: 20) {
            VStack(alignment: .leading, spacing: 14) {
                SectionLabel("Plugged in at", trailing: copy.plugInTrailing)
                if let usual = care.usualPlugIn {
                    ScreenKit.Numeral(value: VoltaFormat.number(usual, digits: usual.rounded() == usual ? 0 : 1), unit: "%", size: 40)
                    Text(copy.plugInSummary)
                        .font(.subheadline).foregroundStyle(ScreenKit.secondary)
                }
                // Ink: a start level is neither energy going in nor a warning.
                levelChart(BatteryCare.occupiedSpan(care.plugIn), tint: Color.voltaTextPrimary.opacity(0.85), title: "Plugged in at")
                Text(copy.lowPlugInLine)
                    .font(.footnote).foregroundStyle(care.lowPlugIns == 0 ? ScreenKit.secondary : ScreenKit.amber)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .voltaFocusIn(0)
    }

    @ViewBuilder
    private func levelChart(_ bins: [BatteryCare.LevelBin], tint: Color, title: String) -> some View {
        if !bins.isEmpty {
            Chart(bins) { bin in
                BarMark(x: .value("Level", bin.label), y: .value("Sessions", bin.sessions))
                    .foregroundStyle(tint)
                    .clipShape(.rect(cornerRadius: 3))
                    .accessibilityLabel("\(title) \(bin.lower == 100 ? "100%" : "\(bin.lower) to \(bin.lower + 9)%")")
                    .accessibilityValue("\(bin.sessions) session\(bin.sessions == 1 ? "" : "s")")
            }
            .chartStyled()
            .frame(height: 150)
        }
    }

    private func sessions(_ care: BatteryCare, _ copy: Copy) -> some View {
        ScreenKit.MetricGroup(title: "Sessions") {
            ScreenKit.Metric(label: "Completed", value: "\(care.sessions)", caption: copy.completedCaption)
            ScreenKit.Metric(label: "Added", value: care.averageAdded.map { "+" + VoltaFormat.number($0, digits: 0) } ?? "—",
                             unit: care.averageAdded == nil ? nil : "pts", caption: copy.addedCaption)
            ScreenKit.Metric(label: "DC fast", value: copy.fastValue, caption: copy.fastCaption)
            ScreenKit.Metric(label: "To 100%", value: copy.fullChargesValue, caption: copy.fullChargesCaption)
        }
        .voltaFocusIn(1)
    }

    // MARK: Loading

    /// Idle stops and charging sessions from the past year, plus the stop
    /// running into the year's start.
    static func fetch(source: any VoltaDataSource, vehicleID id: Int, now: Date = .now,
                      calendar: Calendar = .current) async throws -> Snapshot {
        let from = calendar.date(byAdding: .year, value: -1, to: now)
        let range = DateRange(from: from, to: nil)
        async let idles = fetchAllPages { try await source.idles(vehicleID: id, range: range, cursor: $0) }
        async let charges = fetchAllPages { try await source.charges(vehicleID: id, range: range, cursor: $0) }
        // The endpoint filters stops by start, newest first: the first stop that
        // began before the window may still run into it.
        async let before = source.idles(vehicleID: id, range: DateRange(from: nil, to: from), cursor: nil)
        let (i, c) = try await (idles, charges)
        // Without it the year still shows, flagged as partial; only cancellation is rethrown.
        let b: Page<IdleSummary>?
        do { b = try await before } catch is CancellationError { throw CancellationError() } catch { b = nil }
        let earlier = from.flatMap { cutoff in b?.items.first { $0.start < cutoff } }
        let idlesComplete = i.isComplete && (from == nil || b != nil)
        return Snapshot(care: BatteryCare(idles: BatteryCare.stops(i.items, earlier: earlier), charges: c.items, from: from, now: now),
                        isComplete: idlesComplete && c.isComplete, chargesComplete: c.isComplete, idlesComplete: idlesComplete)
    }

    private func load() async {
        do {
            let snapshot = try await Self.fetch(source: dataSource, vehicleID: vehicleID)
            guard !Task.isCancelled else { return }
            withAnimation(VoltaMotion.animation(VoltaMotion.arrive, reduceMotion: reduceMotion)) { state = .loaded(snapshot) }
        } catch is CancellationError {
        } catch {
            state = .failed(error.localizedDescription)
        }
    }
}

#Preview("Populated") {
    NavigationStack { BatteryCareView() }
}

#Preview("Empty") {
    NavigationStack { BatteryCareView() }
        .environment(\.dataSource, MockDataSource(empty: true))
}

extension BatteryCareView {
    /// The page's words for what was and wasn't found. A zero or a "none" is a
    /// fact about the year only when that history loaded in full; otherwise it is
    /// said of the loaded part, and a count is a lower bound.
    struct Copy: Equatable, Sendable {
        var care: BatteryCare
        var isComplete: Bool
        var chargesComplete: Bool
        var idlesComplete: Bool

        // MARK: Parked

        /// "of 12.5 days parked with a recorded level, …", said of the loaded stops when idles are partial.
        var parkedSummary: String {
            let time = BatteryCare.parkedTime(care.knownMinutes)
            let what = idlesComplete ? "\(time) parked" : "\(time) of loaded parked time"
            return "of \(what) with a recorded level, over stops longer than \(BatteryCare.shortestStopMinutes) minutes."
        }

        /// A band's share of known parked time, or a dash with none.
        func shareText(_ band: BatteryCare.Band) -> String {
            care.share(of: band).map { VoltaFormat.number($0 * 100, digits: 0) + "%" } ?? "—"
        }

        func bandAccessibilityValue(_ band: BatteryCare.Band) -> String {
            "\(shareText(band)) of \(idlesComplete ? "" : "loaded ")parked time with a recorded level, \(BatteryCare.parkedTime(band.minutes))"
        }

        /// Shown only when some known parked time sat below the low level.
        var lowShareLine: String? {
            guard let low = care.lowShare, low > 0 else { return nil }
            return "\(VoltaFormat.number(low * 100, digits: 0))% of \(idlesComplete ? "" : "loaded ")parked time with a recorded level was below \(BatteryCare.lowLevel)%."
        }

        var unknownLine: String? {
            guard care.unknownMinutes > 0 else { return nil }
            let time = BatteryCare.parkedTime(care.unknownMinutes)
            return idlesComplete ? "\(time) parked without a recorded level is left out."
                                 : "\(time) of loaded parked time without a recorded level is left out."
        }

        // MARK: Charging

        var limitTrailing: String? {
            care.acSessions > 0 ? "\(care.acSessions) AC session\(care.acSessions == 1 ? "" : "s")\(chargesComplete ? "" : " loaded")" : nil
        }

        var limitSummary: String {
            "The middle end level of your \(chargesComplete ? "" : "loaded ")AC sessions. DC fast sessions end where you unplug, so they're left out."
        }

        var plugInTrailing: String? {
            care.startsRecorded > 0 ? "\(care.startsRecorded) session\(care.startsRecorded == 1 ? "" : "s")\(chargesComplete ? "" : " loaded")" : nil
        }

        var plugInSummary: String {
            chargesComplete ? "The middle level at which a session started." : "The middle level at which a loaded session started."
        }

        // MARK: Empty and zero states

        var emptyTitle: String { isComplete ? "No battery history yet" : "No battery history loaded" }
        var emptyMessage: String {
            isComplete ? "Parked stops and completed charging sessions from the past year show how the battery is kept."
                       : "Not every stop or session from the past year could be loaded, so there may be history that isn't shown."
        }

        /// Shown in place of the band chart when no parked time has a level.
        var noParkedLevelLine: String {
            switch (care.hasParkedTime, idlesComplete) {
            case (true, true): "No parked stop recorded a battery level in the past year, so the time in each band is unknown."
            case (true, false): "No loaded parked stop recorded a battery level, so the time in each band is unknown; the history is partial."
            case (false, true): "No parked stops recorded in the past year."
            case (false, false): "No parked stops loaded; the history is partial."
            }
        }

        var noSessionsLine: String {
            chargesComplete ? "No completed charging sessions in the past year."
                            : "No completed charging sessions loaded; the history is partial."
        }

        /// Shown in place of the usual limit when no AC session has an end level.
        var noLimitLine: String {
            chargesComplete ? "No AC session recorded an end level in the past year."
                            : "No loaded AC session recorded an end level; the history is partial."
        }

        var fullChargeLine: String {
            guard care.sessions > 0 else { return noSessionsLine }
            guard care.endsRecorded > 0 else {
                return chargesComplete ? "No session recorded an end level, so charges to 100% are unknown."
                                       : "No loaded session recorded an end level, so charges to 100% are unknown; the history is partial."
            }
            let line: String
            if care.fullCharges > 0, let last = care.lastFullCharge {
                let times = care.fullCharges == 1 ? "1 charge" : "\(care.fullCharges) charges"
                let date = last.formatted(.dateTime.month(.abbreviated).day())
                line = chargesComplete ? "\(times) to 100%, the last \(date)."
                                       : "At least \(times) to 100%, the latest loaded \(date)."
            } else {
                line = chargesComplete ? "No recorded charge to 100% in the past year."
                                       : "No loaded session with an end level reached 100%; the history is partial."
            }
            return [line, BatteryCare.coverage(care.endsRecorded, of: care.sessions, level: "an end level")].compactMap { $0 }.joined(separator: " ")
        }

        var lowPlugInLine: String {
            guard care.sessions > 0 else { return noSessionsLine }
            guard care.startsRecorded > 0 else {
                return chargesComplete ? "No session recorded a start level." : "No loaded session recorded a start level; the history is partial."
            }
            let low = BatteryCare.lowLevel
            let line: String
            if care.lowPlugIns == 0 {
                line = chargesComplete ? "No recorded session started below \(low)%."
                                       : "No loaded session with a start level started below \(low)%; the history is partial."
            } else {
                let count = "\(care.lowPlugIns) session\(care.lowPlugIns == 1 ? "" : "s")"
                line = chargesComplete ? "\(count) started below \(low)%." : "At least \(count) started below \(low)%."
            }
            return [line, BatteryCare.coverage(care.startsRecorded, of: care.sessions, level: "a start level")].compactMap { $0 }.joined(separator: " ")
        }

        var completedCaption: String { chargesComplete ? "in the past year" : "loaded; history partial" }

        var addedCaption: String {
            if care.addedSessions > 0 {
                return "average over \(care.addedSessions) of \(care.sessions)\(chargesComplete ? "" : " loaded") with both levels"
            }
            if care.sessions == 0 { return chargesComplete ? "no sessions" : "history partial" }
            return chargesComplete ? "no session with both levels gained charge" : "no loaded session with both levels gained charge"
        }

        /// The DC fast count, or a dash when no session loaded from a partial history.
        var fastValue: String { care.sessions == 0 && !chargesComplete ? "—" : "\(care.fastSessions)" }

        var fastCaption: String {
            guard care.sessions > 0 else { return chargesComplete ? "no sessions" : "history partial" }
            let share = VoltaFormat.number(Double(care.fastSessions) / Double(care.sessions) * 100, digits: 0)
            return chargesComplete ? "\(share)% of sessions" : "\(share)% of loaded sessions"
        }

        /// The 100% count, or a dash when it can't be known.
        var fullChargesValue: String {
            care.endsRecorded > 0 || (care.sessions == 0 && chargesComplete) ? "\(care.fullCharges)" : "—"
        }

        var fullChargesCaption: String {
            if care.sessions == 0 { return chargesComplete ? "no sessions" : "history partial" }
            guard care.endsRecorded > 0 else { return chargesComplete ? "end levels not recorded" : "no loaded end levels" }
            return chargesComplete ? "of \(care.endsRecorded) with an end level" : "of \(care.endsRecorded) loaded with an end level"
        }
    }
}
