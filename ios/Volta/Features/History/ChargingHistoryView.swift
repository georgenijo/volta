import MapKit
import SwiftUI

enum ChargeFilter: String, CaseIterable, Identifiable {
    case all, home, supercharger, other
    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: "All locations"
        case .home: "Home"
        case .supercharger: "Supercharger / DC fast"
        case .other: "Other"
        }
    }

    var systemImage: String {
        switch self {
        case .all: "square.grid.2x2"
        case .home: "house"
        case .supercharger: "bolt.car"
        case .other: "mappin.and.ellipse"
        }
    }

    func matches(_ charge: ChargeSummary) -> Bool {
        switch self {
        case .all: true
        case .home: charge.isAtHome
        case .supercharger: charge.kind == .fast
        case .other: charge.kind == .other
        }
    }
}

extension ChargeSummary {
    enum Kind { case home, fast, other }

    var kind: Kind {
        if fastCharger { return .fast }
        if isAtHome { return .home }
        return .other
    }

    /// Street, then place name, then the first address component (same as the detail title).
    var title: String { ChargePlace.title(self) }

    var kindIcon: String { ChargerKind(self).systemImage }

    var kindTint: Color { ChargerKind(self).fill }

    /// "AC" / "DC", where the place is unknown.
    var currentLabel: String { fastCharger ? "DC" : "AC" }

    func matches(query: String) -> Bool {
        guard !query.isEmpty else { return true }
        return [placeName, address, street, city].compactMap { $0 }.contains { $0.localizedCaseInsensitiveContains(query) }
    }
}

/// Where the Charging tab can navigate. A session is named by ID and
/// resolved against the loaded list, so an open session follows a refresh.
enum ChargingRoute: Hashable, Sendable {
    case charge(Int)
    case insight(MoreRoute)
}

/// Charging tab: map hero under the system bar, totals, shortcuts and
/// day-grouped sessions. On a wide regular-width window the list and the
/// selected session sit side by side.
struct ChargingHistoryView: View {
    @Environment(\.dataSource) private var dataSource
    @Environment(\.vehicleID) private var vehicleID
    @Environment(\.units) private var units
    @Environment(\.barsOnSide) private var barsOnSide
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Optional so previews without an app model still render.
    @Environment(AppModel.self) private var model: AppModel?

    @State private var feed = HistoryFeed<ChargeSummary>()
    @State private var recap = ChargingRecapModel()
    /// Tesla's bills, for charges made while nothing was recording.
    @State private var billed = BilledChargesModel()
    /// Bumped by a pull to refresh that brought data, for its haptic.
    @State private var refreshes = 0
    @State private var range: HistoryRange
    @State private var filter: ChargeFilter = .all
    @State private var searching = false
    @State private var query = ""
    @State private var showMap = false
    @State private var places = HistoryPlaces()
    @State private var path: [ChargingRoute] = []
    @State private var selectedCluster: HistoryClusterSelection?
    @State private var showingCustomRange = false
    @State private var searchHeight: CGFloat = 0
    /// The whole tab, which decides between a stack and a split.
    @State private var window = HistoryWindow()
    /// The list's own area, inside the system bars.
    @State private var page = HistoryWindow()

    /// Totals and shortcuts share the detail screen's side margin.
    private static let margin = ChargingDetailView.margin

    init(range: HistoryRange = .thirtyDays) {
        _range = State(initialValue: range)
    }

    private var split: Bool { sizeClass == .regular && window.isWide }
    /// Side bars along the list's edges: none in a split, whose list column touches no bar.
    private var sideBars: EdgeInsets {
        split ? EdgeInsets() : EdgeInsets(top: 0, leading: window.safeArea.leading, bottom: 0, trailing: window.safeArea.trailing)
    }

    private var visible: [ChargeSummary] {
        feed.items.filter { filter.matches($0) && $0.matches(query: query) }
    }

    /// Billed sessions the loaded list would otherwise miss.
    private var unrecorded: [ChargeEntry] {
        guard let asOf = feed.loadedAt, let range = billed.judged(feed.key, range: feed.range) else { return [] }
        return ChargeEntry.unrecorded(billed.sessions, recorded: feed.items, nearby: billed.nearby, hasMore: feed.hasMore, range: range, asOf: asOf)
    }

    /// Those that pass the same filter and search as the recorded sessions.
    private func matching(_ entries: [ChargeEntry]) -> [ChargeEntry] {
        entries.filter {
            guard case .billed(let charge, _) = $0 else { return false }
            return filter.matches(charge) && charge.matches(query: query)
        }
    }

    private var rates: ElectricityRates {
        model?.settings.rates ?? ElectricityRates(home: nil, dcFast: nil, currency: units.currency)
    }

    private var selectedCharge: Int? {
        guard split, case .charge(let id) = path.first else { return nil }
        return id
    }

    var body: some View {
        HistoryNavigation(path: $path, split: split, window: window) {
            root
        } destination: { route in
            switch route {
            case .charge(let id):
                if let charge = feed.items.first(where: { $0.id == id }) {
                    ChargingDetailView(charge: charge)
                        .environment(\.pushMoreRoute) { [path = $path] next in path.wrappedValue.append(.insight(next)) }
                } else {
                    HistoryMissingSelection(systemImage: "bolt.fill", title: "Session not loaded",
                                            message: "This charging session is no longer in the list for this range.")
                }
            case .insight(let route):
                // Charger Map's own pushes join this tab's path.
                route.destination
                    .environment(\.pushMoreRoute) { [path = $path] next in path.wrappedValue.append(.insight(next)) }
            }
        } placeholder: {
            HistorySelectionPlaceholder(systemImage: "bolt.fill", title: "No session selected",
                                        message: "Choose a charging session to see its curve, cost and details.")
        }
        .readsHistoryWindow($window)
        .task(id: loadKey) {
            await load()
            #if DEBUG
            openDemoCharge()
            #endif
        }
        // The month's recap ignores the range; it reloads for another vehicle or month.
        .task(id: vehicleID) { await recap.loadIfNeeded(source: dataSource, vehicleID: vehicleID) }
        .voltaFeedback(.selection, trigger: range)
        .voltaFeedback(.selection, trigger: filter)
        .voltaFeedback(.refreshed, trigger: refreshes)
    }

    private func animate(_ change: () -> Void) {
        withAnimation(VoltaMotion.animation(VoltaMotion.snappy, reduceMotion: reduceMotion), change)
    }

    private var root: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .readsHistoryWindow($page)
            .overlay(alignment: .top) {
                if searching {
                    HistorySearchField(text: $query, prompt: "Search locations") {
                        animate { searching = false }
                    }
                    .padding(.top, 4)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .onGeometryChange(for: CGFloat.self) { $0.size.height + 4 } action: { searchHeight = $0 }
                    .onDisappear { searchHeight = 0 }
                }
            }
            .historyScreenBackground()
            .toolbarTitleDisplayMode(.inline)
            .toolbarBackgroundVisibility(.hidden, for: .navigationBar)
            .toolbar { toolbar }
            .historyRangeSheet(isPresented: $showingCustomRange, range: $range)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        HistoryBarTitle(title: "Charging", barsOnSide: barsOnSide)
        ToolbarItemGroup(placement: .topBarLeading) {
            HistoryRangeMenu(range: $range, showsValue: !barsOnSide) { showingCustomRange = true }
            HistoryFilterMenu(isActive: filter != .all) {
                Picker("Location", selection: $filter) {
                    ForEach(ChargeFilter.allCases) { f in
                        Label(f.title, systemImage: f.systemImage).tag(f)
                    }
                }
            }
        }
        .historyPriority()
        ToolbarItemGroup(placement: .topBarTrailing) {
            HistoryToolbarButton(title: "Search", systemImage: "magnifyingglass", isOn: searching,
                                 identifier: "button.history.search") {
                animate { searching.toggle(); if !searching { query = "" } }
            }
            HistoryToolbarButton(title: showMap ? "List" : "Map", systemImage: showMap ? "list.bullet" : "map",
                                 isOn: showMap, identifier: "button.history.map") {
                animate { showMap.toggle() }
            }
        }
    }

    private func open(_ route: ChargingRoute) { path.historyOpen(route, split: split) }

    #if DEBUG
    /// Screenshot aid (DEBUG): `-demoOpenCharge fast|home|<id>` opens that
    /// session once the list has loaded.
    private func openDemoCharge() {
        guard path.isEmpty, let target = UserDefaults.standard.string(forKey: "demoOpenCharge") else { return }
        let match = feed.items.first { charge in
            switch target {
            case "fast": charge.fastCharger
            case "home": charge.kind == .home
            default: String(charge.id) == target
            }
        }
        if let match { open(.charge(match.id)) }
    }
    #endif

    /// The list this screen shows; a tab that comes back to the same key keeps its pages.
    private var loadKey: HistoryLoadKey { HistoryLoadKey(range: range, vehicleID: vehicleID) }

    private var fetch: HistoryFeed<ChargeSummary>.Fetch {
        let ds = dataSource, vid = vehicleID
        return { r, c in try await ds.charges(vehicleID: vid, range: r, cursor: c) }
    }

    private var fetchBilled: BilledChargesModel.Fetch {
        let ds = dataSource, vid = vehicleID
        return { try await ds.billedCharges(vehicleID: vid, cursor: $0) }
    }

    /// Loads the list unless it already holds this range and vehicle.
    private func load() async {
        let key = loadKey, dates = range.dateRange(), bills = billed, fetchBills = fetchBilled, fetchCharges = fetch
        async let missed: Void = bills.loadIfNeeded(key: key, range: dates, fetch: fetchBills, charges: fetchCharges)
        await feed.loadIfNeeded(key: key, range: dates, fetch: fetchCharges)
        await missed
    }

    private func reload(skeleton: Bool = false) async {
        await feed.reload(key: loadKey, range: range.dateRange(), fetch: fetch, showSkeleton: skeleton)
    }

    /// The title in the content while the bars are on the side.
    @ViewBuilder private var inlineTitle: some View {
        if barsOnSide {
            HistoryInlineTitle(title: "Charging", subtitle: range.menuTitle)
                .padding(.horizontal, HistoryTheme.gutter)
                .padding(.top, VoltaSpacing.sm)
        }
    }

    @ViewBuilder private var content: some View {
        switch feed.phase {
        case .loading:
            ChargingSkeleton(margin: Self.margin)
                .padding(.top, searchHeight).safeAreaInset(edge: .top, spacing: 0) { inlineTitle }
        case .failed(let message):
            ErrorState(title: "Couldn't load charges", message: message) { await reload(skeleton: true) }
                .historyCentered()
                .padding(.top, searchHeight)
                .safeAreaInset(edge: .top, spacing: 0) { inlineTitle }
        case .loaded:
            let unrecorded = unrecorded, missed = matching(unrecorded)
            if feed.items.isEmpty && unrecorded.isEmpty {
                EmptyState(systemImage: "bolt.slash",
                           title: range.emptyPhrase.map { "No charges \($0)" } ?? "No charges yet",
                           message: range == .all
                               ? "Sessions appear here once TeslaMate records a charge."
                               : "Nothing was recorded in this range. A longer one may hold older sessions.",
                           action: range == .all ? nil : .init("Show all time", systemImage: "calendar") { range = .all })
                    .historyCentered()
                    .padding(.top, searchHeight)
                    .safeAreaInset(edge: .top, spacing: 0) { inlineTitle }
            } else if visible.isEmpty && missed.isEmpty && !feed.hasMore {
                EmptyState(systemImage: "line.3.horizontal.decrease",
                           title: "No matching charges",
                           message: "No session in this range matches the search or location filter.",
                           action: .init("Show every location", systemImage: "xmark.circle") {
                               filter = .all
                               query = ""
                           })
                    .historyCentered()
                    .padding(.top, searchHeight)
                    .safeAreaInset(edge: .top, spacing: 0) { inlineTitle }
            } else if showMap {
                mapView.padding(.top, searchHeight)
            } else {
                list(missed: missed)
            }
        }
    }

    private func list(missed: [ChargeEntry]) -> some View {
        let needsPlaces = visible.contains { $0.needsPlaces }
        let top = page.safeArea.top
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                let located = visible.compactMap { c in c.location(places.state).coordinate.map { ($0, ChargerKind(c)) } }
                // The inline title (bars on the side) and the search field sit
                // on the map: the map grows by them so the pins keep their space.
                let title: CGFloat = (barsOnSide ? 44 : 0) + searchHeight
                SessionsMapHero(coordinates: located.map(\.0), kinds: located.map(\.1),
                                height: top + title + page.reveal(barsOnSide ? 0.28 : 0.24, 140...190), topInset: top + title) {
                    animate { showMap = true }
                }
                .overlay(alignment: .topLeading) { inlineTitle.padding(.top, top).historySides(sideBars) }
                ChargingHero(scope: HistoryTotalsScope.title(period: range.periodLabel, hasMore: feed.hasMore, noun: "sessions"),
                             charges: visible, partial: feed.hasMore, missed: missed.count) { open(.insight($0)) }
                    .padding(.horizontal, Self.margin)
                    .padding(.bottom, 24)
                    .voltaReadableWidth()
                    .historySides(sideBars)
                    .voltaFocusIn(0)
                ChargingRecapCard(state: recap.state, retry: { await recap.load(source: dataSource, vehicleID: vehicleID) }) {
                    open(.insight(.chargingInsights))
                }
                .padding(.horizontal, HistoryTheme.gutter)
                .padding(.bottom, 29)
                .voltaReadableWidth()
                .historySides(sideBars)
                .voltaFocusIn(1)
                let entries = ChargeEntry.merge(visible, missed)
                let order = Dictionary(entries.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
                ForEach(DayGroup.group(entries, by: \.start)) { group in
                    ChargeDayHeader(day: group.day, title: group.title, trailing: dayTrailing(group.items))
                        .voltaReadableWidth()
                        .historySides(sideBars)
                    VStack(spacing: 12) {
                        ForEach(group.items) { entry in
                            row(entry).chargeRowFocusIn((order[entry.id] ?? 0) + 2)
                        }
                    }
                    .padding(.horizontal, HistoryTheme.gutter)
                    .padding(.top, 14).padding(.bottom, 26)
                    .voltaReadableWidth()
                    .historySides(sideBars)
                }
                HistoryPageFooter(feed: feed) { await reload() }
                    .padding(.horizontal, HistoryTheme.gutter)
                    .historySides(sideBars)
            }
        }
        // Under the bars, so the map reaches the edges; the rest keeps clear of them.
        .ignoresSafeArea(edges: sideBars.barEdges.union(.top))
        .contentMargins(.bottom, HistoryTheme.bottomInset, for: .scrollContent)
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("scroll.charging")
        .refreshable { await refresh() }
        .task(id: needsPlaces) {
            if needsPlaces { await places.load(dataSource: dataSource, vehicleID: vehicleID) }
        }
    }

    @ViewBuilder private func row(_ entry: ChargeEntry) -> some View {
        switch entry {
        case .recorded(let charge):
            Button { open(.charge(charge.id)) } label: {
                ChargeRow(charge: charge).historySelected(selectedCharge == charge.id)
            }
            .buttonStyle(VoltaPressStyle())
            .accessibilityIdentifier("row.charge.\(charge.id)")
        case .billed(let charge, let start):
            BilledChargeRow(charge: charge, start: start)
                .accessibilityIdentifier("row.billed.\(charge.id)")
        }
    }

    /// Pull to refresh: the list, Tesla's bills and the month's recap together; the haptic
    /// plays only when the list came back.
    private func refresh() async {
        let source = dataSource, vid = vehicleID, model = recap, bills = billed, key = loadKey, dates = range.dateRange(), fetchBills = fetchBilled, fetchCharges = fetch
        async let month = model.load(source: source, vehicleID: vid)
        async let missed: Void = bills.load(key: key, range: dates, fetch: fetchBills, charges: fetchCharges)
        await reload()
        _ = await month
        await missed
        if feed.phase == .loaded, feed.refreshError == nil { refreshes += 1 }
    }

    /// "1 session • +47.6 kWh • $14.28". The cost shows only when every
    /// session resolves in one currency, with "~" if any is estimated. Billed
    /// energy isn't energy added, so a day with a billed session shows none.
    private func dayTrailing(_ items: [ChargeEntry]) -> String {
        var parts = ["\(items.count) \(items.count == 1 ? "session" : "sessions")"]
        let recorded = items.compactMap { if case .recorded(let charge) = $0 { charge } else { nil } }
        if recorded.count == items.count, let kwh = PartialSum(recorded.map(\.energyAddedKwh)).value { parts.append("+" + VoltaFormat.energy(kwh)) }
        let costs: [ChargeCost?] = items.map { entry in
            switch entry {
            case .recorded(let charge): ChargeCost.resolve(charge, rates: rates)
            case .billed(let charge, _): charge.price.map { ChargeCost(amount: $0.amount, currency: $0.currency, isEstimated: false) }
            }
        }
        if let first = costs.first ?? nil, costs.allSatisfy({ $0?.currency == first.currency }) {
            let total = costs.reduce(0) { $0 + ($1?.amount ?? 0) }
            parts.append((costs.contains { $0?.isEstimated == true } ? "~" : "") + VoltaFormat.money(total, currency: first.currency))
        }
        return parts.joined(separator: " • ")
    }

    // MARK: Map

    private var mapView: some View {
        let grouping = HistoryMapGrouping(visible) { $0.location(places.state) }
        let pins = grouping.clusters.map { cluster in
            let first = cluster.items[0]
            let kwh = VoltaFormat.energy(PartialSum(cluster.items.map(\.energyAddedKwh)).value, fractionDigits: 0)
            return HistoryMapPin(id: cluster.id, coordinate: cluster.coordinate, title: cluster.title(\.title),
                                 subtitle: "\(cluster.items.count)× · \(kwh)",
                                 systemImage: first.kindIcon, tint: first.kindTint, charger: ChargerKind(agreeing: cluster.items),
                                 active: cluster.items.contains { $0.end == nil }, sessions: cluster.items.count)
        }
        let needsPlaces = visible.contains { $0.needsPlaces }
        return HistorySessionsMap(pins: pins, summary: grouping.summary, retryPlaces: {
            Task { await places.retry(dataSource: dataSource, vehicleID: vehicleID) }
        }) { id in
            guard let cluster = grouping.clusters.first(where: { $0.id == id }) else { return }
            if cluster.items.count == 1 {
                open(.charge(cluster.items[0].id))
            } else {
                selectedCluster = HistoryClusterSelection(id: cluster.id, title: cluster.title(\.title),
                                                          itemIDs: cluster.items.map(\.id))
            }
        }
        // Above the map, not over it, so the camera never frames pins underneath.
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(alignment: .leading, spacing: 8) {
                inlineTitle
                HistoryMapScopeBar(feed: feed, period: range.periodLabel, noun: "sessions", count: visible.count) { await reload() }
                    .padding(.horizontal, HistoryTheme.gutter)
            }
            .padding(.vertical, 8)
            .background(HistoryTheme.background)
        }
        .sheet(item: $selectedCluster) { selection in
            HistoryClusterSheet(title: selection.title,
                                items: feed.items.filter { selection.itemIDs.contains($0.id) }) { charge in
                selectedCluster = nil
                open(.charge(charge.id))
            } row: { ChargeRow(charge: $0) }
        }
        .task(id: needsPlaces) {
            if needsPlaces { await places.load(dataSource: dataSource, vehicleID: vehicleID) }
        }
    }
}

// MARK: - Map hero

/// Dim private MapKit tiles framing the listed sessions, fading into the
/// totals. Nothing is geocoded or searched; with no coordinates it stays blank.
struct SessionsMapHero: View {
    var coordinates: [CLLocationCoordinate2D]
    /// Charger kind per coordinate (same order): pins become kind badges.
    /// Nil draws plain dots in `pin`.
    var kinds: [ChargerKind]? = nil
    var height: CGFloat
    var fade: CGFloat = VoltaMapChrome.fade
    /// Space at the top the camera keeps clear: the status bar and system bar.
    var topInset: CGFloat = 110
    var pin: Color = HistoryTheme.pin
    var expand: () -> Void
    /// Side bars the map runs under: pins stay clear of them.
    @Environment(\.historySideBars) private var sideBars

    private struct Spot: Identifiable {
        /// The place, to roughly 100 m: the same place keeps its pin whatever
        /// else the list holds.
        var id: String
        var coordinate: CLLocationCoordinate2D
        var kind: ChargerKind?
    }

    /// One pin per spot, to roughly 100 m; the first session's kind marks it.
    private var spots: [Spot] {
        var seen = Set<String>()
        return coordinates.enumerated().compactMap { index, c in
            let place = String(format: "%.3f,%.3f", c.latitude, c.longitude)
            guard seen.insert(place).inserted else { return nil }
            return Spot(id: place, coordinate: c, kind: kinds.flatMap { index < $0.count ? $0[index] : nil })
        }
    }

    var body: some View {
        ZStack {
            HistoryTheme.background
            let spots = spots
            if !spots.isEmpty {
                // Whole badges at least 24 pt below the bar (the page's safe
                // area ends about 9 pt under it) and 24 pt above the fade.
                // A backdrop: no padding, so the logo and Legal link stay at
                // the map's bottom edge, under the fade and the page.
                PinnedMap(items: spots, coordinate: \.coordinate, safe: EdgeInsets(),
                          clearance: EdgeInsets(top: topInset + 16, leading: 24, bottom: fade + 24, trailing: 24).clearing(bars: sideBars),
                          dim: 0.65, interactive: false, pinAnchor: .center) { spot in
                    if let kind = spot.kind {
                        ChargerBadge(kind: kind)
                    } else {
                        Circle().fill(pin.opacity(0.8)).frame(width: 13, height: 13)
                    }
                }
                .backdrop()
                .allowsHitTesting(false)
                .overlay {
                    Color.clear.contentShape(.rect).onTapGesture(perform: expand)
                        .accessibilityHidden(true)
                }
            }
        }
        .overlay(alignment: .top) {
            // Keeps the bar and title legible over the tiles.
            LinearGradient(colors: [HistoryTheme.background.opacity(0.6), HistoryTheme.background.opacity(0)],
                           startPoint: .top, endPoint: .bottom)
                .frame(height: topInset + 20)
                .allowsHitTesting(false)
        }
        .overlay(alignment: .bottom) {
            LinearGradient(colors: [HistoryTheme.background.opacity(0), HistoryTheme.background],
                           startPoint: .top, endPoint: .bottom)
                .frame(height: fade)
                .allowsHitTesting(false)
        }
        .frame(height: height)
        .clipped()
        // Full width: on iPhone Duo the tiles continue under the side strip.
        .ignoresSafeArea(edges: .horizontal)
        .accessibilityHidden(true)
    }
}

/// Fixed private MapKit tiles drained to grey, centred on one coordinate,
/// with its pin drawn over the map so it keeps its colour. Nothing is
/// geocoded or searched.
struct GreyTileMap<Pin: View>: View {
    enum Framing {
        /// One pin at the camera's centre.
        case camera(CLLocationCoordinate2D, distance: Double)
    }

    var framing: Framing
    /// Area the camera frames; the Maps logo and Legal link sit above the bottom inset.
    var insets: EdgeInsets
    /// Darkens the tiles, never the attribution.
    var dim: Double = 0
    /// The pin (index 0).
    @ViewBuilder var pin: (Int) -> Pin

    var body: some View {
        map
            .voltaBasemap()
            .safeAreaPadding(insets)
            .voltaMapDim(dim, bottom: insets.bottom)
            .overlay {
                GeometryReader { geo in
                    let w = geo.size.width - insets.leading - insets.trailing
                    let h = geo.size.height - insets.top - insets.bottom
                    pin(0).position(x: insets.leading + w / 2, y: insets.top + h / 2)
                }
                .allowsHitTesting(false)
            }
    }

    @ViewBuilder private var map: some View {
        switch framing {
        case .camera(let center, let distance):
            Map(initialPosition: .camera(MapCamera(centerCoordinate: center, distance: distance, heading: 0, pitch: 0)), interactionModes: [])
        }
    }
}

// MARK: - Hero

/// Period and session count, total energy added, then shortcuts to the
/// cost map and the charging insights (energy mix and cost per distance).
struct ChargingHero: View {
    var scope: String
    var charges: [ChargeSummary]
    var partial: Bool
    /// Billed sessions listed below that these totals leave out.
    var missed = 0
    var open: (MoreRoute) -> Void
    @Environment(\.units) private var units

    var body: some View {
        let totals = ChargingTotals(charges, fallbackCurrency: units.currency)
        let energy = totals.energyAddedKwh.value
        let count = "\(charges.count)\(partial ? "+" : "") \(charges.count == 1 && !partial ? "session" : "sessions")"
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 15) {
                Text("\(scope) · \(count)")
                    .font(.voltaLabel)
                    .foregroundStyle(HistoryTheme.secondary)
                    .lineLimit(1).minimumScaleFactor(0.7)
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    if let energy {
                        RollingNumber(value: energy) { VoltaFormat.number($0, digits: energy >= 100 ? 0 : 1) }
                            .font(.system(size: 47, weight: .heavy))
                            .foregroundStyle(.voltaTextPrimary)
                            .lineLimit(1).minimumScaleFactor(0.6)
                    } else {
                        Text("—").font(.system(size: 47, weight: .heavy)).foregroundStyle(HistoryTheme.secondary)
                    }
                    Text("kWh added").font(.system(size: 13, weight: .regular)).foregroundStyle(HistoryTheme.secondary)
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("screen.charging")
            HistoryHeroNotes(notes: totals.notes + missedNote).padding(.top, 8)
            HStack(spacing: 10) {
                // Ink, not green: green is energy going in, and this is money and places.
                ChargingShortcut(title: "Costs and places") {
                    Image(systemName: "mappin.and.ellipse").font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Color.voltaTextPrimary)
                } action: { open(.chargerMap) }
                .accessibilityIdentifier("button.charging.costs")
                ChargingShortcut(title: "Energy mix") {
                    EnergyMixGlyph()
                } action: { open(.chargingInsights) }
                .accessibilityIdentifier("button.charging.energy-mix")
            }
            .padding(.top, 28)
        }
    }

    private var missedNote: [String] {
        missed == 0 ? [] : ["Plus \(missed) \(missed == 1 ? "session" : "sessions") known only from Tesla's bills"]
    }
}

/// Outlined shortcut pill: glyph, title, and a trailing "↗".
private struct ChargingShortcut<Icon: View>: View {
    var title: String
    @ViewBuilder var icon: Icon
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                icon.fixedSize()
                // Sized to its text: on a narrow window the longer title takes the wider pill.
                Text(title).font(.system(size: 12, weight: .medium)).foregroundStyle(.voltaTextPrimary)
                    .lineLimit(1).fixedSize()
                Spacer(minLength: 4)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 12, weight: .regular)).foregroundStyle(HistoryTheme.secondary)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 45)
            .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.voltaInk.opacity(0.1), lineWidth: 1))
            .contentShape(.rect(cornerRadius: 20))
        }
        .buttonStyle(VoltaPressStyle())
    }
}

/// Three stacked bars, brightest on top.
private struct EnergyMixGlyph: View {
    var body: some View {
        VStack(spacing: 2.3) {
            RoundedRectangle(cornerRadius: 2, style: .continuous).fill(HistoryTheme.green).frame(height: 8.7)
            RoundedRectangle(cornerRadius: 2, style: .continuous).fill(HistoryTheme.green.opacity(0.6)).frame(height: 4.7)
            RoundedRectangle(cornerRadius: 2, style: .continuous).fill(HistoryTheme.green.opacity(0.4)).frame(height: 4.3)
        }
        .frame(width: 14)
        .accessibilityHidden(true)
    }
}

// MARK: - Day header

/// Calendar glyph (secondary) and day (primary text: it is a heading, not a
/// link), the day's totals on the right, then a full-width hairline.
struct ChargeDayHeader: View {
    var day: Date
    var title: String
    var trailing: String
    var tint: Color = .voltaTextPrimary

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 9) {
                CalendarDayBadge(day: day, tint: HistoryTheme.secondary)
                Text(title).font(.system(size: 15, weight: .semibold)).foregroundStyle(tint).lineLimit(1)
                Spacer(minLength: 8)
                Text(trailing)
                    .scaledFont(11).monospacedDigit()
                    .foregroundStyle(HistoryTheme.secondary)
                    .lineLimit(1).minimumScaleFactor(0.8)
            }
            .padding(.horizontal, 29)
            .padding(.bottom, 11)
            Rectangle().fill(HistoryTheme.hairline).frame(height: 1)
        }
        .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
    }
}

/// Small outlined calendar page with the day of the month.
struct CalendarDayBadge: View {
    var day: Date
    var tint: Color = HistoryTheme.blue

    var body: some View {
        Text(day.formatted(.dateTime.day()))
            .font(.system(size: 6.5, weight: .bold)).monospacedDigit()
            .padding(.top, 1.5)
            .frame(width: 13, height: 11)
            .overlay(alignment: .top) { Rectangle().frame(height: 2) }
            .overlay(RoundedRectangle(cornerRadius: 2, style: .continuous).strokeBorder(lineWidth: 1.2))
            .clipShape(.rect(cornerRadius: 2, style: .continuous))
            .foregroundStyle(tint)
    }
}

// MARK: - Row

struct ChargeRow: View {
    var charge: ChargeSummary
    @Environment(\.units) private var units
    /// Optional so previews without an app model still render.
    @Environment(AppModel.self) private var model: AppModel?

    private var cost: ChargeCost? {
        ChargeCost.resolve(charge, rates: model?.settings.rates ?? ElectricityRates(home: nil, dcFast: nil, currency: units.currency))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                VStack(alignment: .leading, spacing: 6.2) {
                    HStack(alignment: .center, spacing: 8.3) {
                        Circle().fill(HistoryTheme.green).frame(width: 7.7, height: 7.7).frame(width: 16)
                        Text(charge.city ?? charge.title)
                            .font(.system(size: 16, weight: .bold)).foregroundStyle(.voltaTextPrimary)
                            .lineLimit(1).minimumScaleFactor(0.75)
                    }
                    HStack(spacing: 4) {
                        Text(charge.start.historyTime)
                        Text("→").foregroundStyle(HistoryTheme.tertiary)
                        Text(charge.end?.historyTime ?? "Now")
                    }
                    .scaledFont(11).monospacedDigit().foregroundStyle(HistoryTheme.secondary)
                }
                Spacer(minLength: 0)
                VStack(alignment: .trailing, spacing: 1) {
                    Text(charge.energyAddedKwh.map { "+" + VoltaFormat.energy($0) } ?? "—")
                        .font(.system(size: 14.5, weight: .semibold)).monospacedDigit().foregroundStyle(.voltaTextPrimary)
                    if let kw = averagePowerKw {
                        Text("\(VoltaFormat.number(kw)) kW")
                            .scaledFont(11).monospacedDigit().foregroundStyle(HistoryTheme.secondary)
                    }
                }
                .fixedSize()
            }
            if let bar = ChargeSocBar(start: charge.startBatteryLevel, end: charge.endBatteryLevel) {
                ChargeSocBarView(bar: bar, numberSize: 13.5).padding(.top, 13.6)
            }
            Rectangle().fill(HistoryTheme.hairline).frame(height: 1).padding(.top, 14)
            HStack(spacing: 8) {
                metric("clock", VoltaFormat.duration(charge.durationMin))
                Circle().fill(HistoryTheme.tertiary).frame(width: 2.5, height: 2.5)
                metric("creditcard.fill", costText)
                if needsRate { SetRateButton(settings: model?.settings, size: 11, link: true) }
                Spacer(minLength: 8)
                Text(place).scaledFont(11).foregroundStyle(HistoryTheme.secondary).lineLimit(1)
                ChargePlaceBadge(charge: charge, size: 16)
            }
            .padding(.top, 14)
        }
        .padding(.leading, 14).padding(.trailing, 14.3)
        .padding(.top, 15).padding(.bottom, 12.7)
        .driveSurface(radius: 22)
        .accessibilityElement(children: .combine)
    }

    /// Recorded average, else energy over time. Unknown stays hidden.
    private var averagePowerKw: Double? {
        if let avg = charge.avgPowerKw, avg.isFinite, avg > 0 { return avg }
        guard let kwh = charge.energyAddedKwh, charge.durationMin >= 1 else { return nil }
        return kwh / (charge.durationMin / 60)
    }

    /// Network, else the place name, else the current type.
    private var place: String {
        ChargePlace.network(charge) ?? charge.placeName.flatMap { $0.isEmpty ? nil : $0 } ?? (charge.fastCharger ? "DC fast" : "AC")
    }

    /// Recorded cost, or "~$4.52" when estimated from the electricity rate.
    private var costText: String {
        guard let cost else { return "—" }
        let amount = VoltaFormat.money(cost.amount, currency: cost.currency)
        return cost.isEstimated ? "~" + amount : amount
    }

    /// Energy is known but no rate applies, so the cost can't be estimated.
    private var needsRate: Bool { cost == nil && charge.energyAddedKwh != nil && model != nil }

    private func metric(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.system(size: 10, weight: .medium))
            Text(text).scaledFont(11).monospacedDigit()
        }
        .foregroundStyle(HistoryTheme.secondary)
        .lineLimit(1).fixedSize()
    }
}

// MARK: - Place badge

/// The place's charger badge, as on the maps: the Tesla network's red "T",
/// otherwise the kind's glyph on its colour.
struct ChargePlaceBadge: View {
    var charge: ChargeSummary
    var size: CGFloat

    var body: some View { ChargerBadge(kind: ChargerKind(charge), size: size) }
}

extension HistoryTheme {
    /// Session location dot on maps.
    static let pin = Color(hex: 0xD9604C)  // appearance: fixed (a map marker, reads on both maps)
    /// Tesla Supercharger badge.
    static let teslaRed = Color(hex: 0xE0453A)  // appearance: fixed (the network's red)
}

// MARK: - States

extension View {
    /// An empty or error state in the middle of the tab, a little above centre.
    func historyCentered() -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Spacer(minLength: 0)
            self
            Spacer(minLength: 0)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .padding(.bottom, 40)
    }

    /// Rows in the first screenful come into focus in turn; rows further down
    /// appear as they scroll in, without an entrance.
    @ViewBuilder func chargeRowFocusIn(_ index: Int) -> some View {
        if index <= VoltaMotion.maxStaggered { voltaFocusIn(index) } else { self }
    }
}

/// The Charging tab's own layout while the first page loads: totals, the
/// month's recap and a day of rows, as placeholder shapes.
private struct ChargingSkeleton: View {
    var margin: CGFloat

    var body: some View {
        let rows = (0..<3).map(ChargeSummary.skeleton)
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Color.clear.frame(height: 150)
                ChargingHero(scope: "Last 30 days", charges: rows, partial: false) { _ in }
                    .padding(.horizontal, margin)
                    .padding(.bottom, 24)
                ChargingRecapCard(state: .loading, retry: {}, open: {})
                    .padding(.horizontal, HistoryTheme.gutter)
                    .padding(.bottom, 29)
                ChargeDayHeader(day: .now, title: "Today", trailing: "3 sessions • +90 kWh")
                VStack(spacing: 12) {
                    ForEach(rows) { ChargeRow(charge: $0) }
                }
                .padding(.horizontal, HistoryTheme.gutter)
                .padding(.top, 14)
            }
            .voltaReadableWidth()
            .voltaSkeleton(true)
        }
        .scrollDisabled(true)
        .scrollIndicators(.hidden)
        .accessibilityIdentifier("charging.loading")
    }
}

extension ChargeSummary {
    /// A placeholder session for loading skeletons (synthetic values).
    static func skeleton(_ index: Int) -> ChargeSummary {
        let start = Date.now.addingTimeInterval(Double(-index) * 3 * 3600)
        return ChargeSummary(id: -1 - index, start: start, end: start.addingTimeInterval(3600), address: nil,
                             placeName: "Placeholder", energyAddedKwh: 30, energyUsedKwh: nil, startBatteryLevel: 40,
                             endBatteryLevel: 80, durationMin: 60, maxPowerKw: 11, fastCharger: false, cost: 6,
                             currency: "USD", outsideTempAvgC: nil, city: "Placeholder city")
    }
}

#Preview("Charging") {
    ChargingHistoryView()
        .environment(\.dataSource, MockDataSource())
}

#Preview("Charging · empty") {
    ChargingHistoryView()
        .environment(\.dataSource, MockDataSource(empty: true))
}

#Preview("Charging · error") {
    ChargingHistoryView()
        .environment(\.dataSource, HistoryPreviewFailingSource())
}
