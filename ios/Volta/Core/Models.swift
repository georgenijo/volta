import Foundation

// Swift mirror of docs/API.md. Metric units throughout; convert for display
// with UnitPreferences. Optional means "not recorded", never zero.

struct Device: Codable, Hashable, Sendable, Identifiable {
    var id: Int
    var name: String
    var createdAt: Date
    var lastSeenAt: Date?
}

struct PairResponse: Codable, Sendable {
    var token: String
    var device: Device
}

/// Whether the server accepts Sign in with Apple, and whether an Apple Account is enrolled on it.
struct AppleSignInStatus: Codable, Hashable, Sendable {
    var available: Bool
    var linked: Bool
}

struct Vehicle: Codable, Hashable, Sendable, Identifiable {
    var id: Int
    var name: String
    var model: String?
    var trim: String?
    var exteriorColor: String?
    var vinSuffix: String?
    var firmware: String?
    /// false: the server has no battery reading for this car yet, so status
    /// returns 409 `data_unavailable`. nil: a server that predates the field.
    var hasData: Bool? = nil
}

extension Vehicle {
    /// Where an automatic (not user-chosen) selection lands: the first vehicle,
    /// in server order, not known to lack data. Never hides a car: with no
    /// vehicle reporting data it is simply the first.
    static func automaticChoice(in vehicles: [Vehicle]) -> Vehicle? {
        vehicles.first { $0.hasData != false } ?? vehicles.first
    }
}

enum VehicleState: String, Codable, Sendable {
    case online, asleep, offline, driving, charging, updating
}

enum ChargingState: String, Codable, Sendable {
    case disconnected, stopped, charging, complete
}

struct Location: Codable, Hashable, Sendable {
    var latitude: Double
    var longitude: Double
    var heading: Double?
    var address: String?
    var placeName: String?
}

struct VehicleStatus: Codable, Hashable, Sendable {
    var vehicleId: Int
    var state: VehicleState
    var updatedAt: Date
    var batteryLevel: Int
    var usableBatteryLevel: Int?
    var ratedRangeKm: Double?
    var estRangeKm: Double?
    var chargeLimit: Int?
    var chargingState: ChargingState?
    var chargerPowerKw: Double?
    var minutesToFull: Int?
    var insideTempC: Double?
    var outsideTempC: Double?
    var climateOn: Bool?
    var driverTempSettingC: Double?
    var locked: Bool?
    var sentryMode: Bool?
    var odometerKm: Double?
    var location: Location?
    /// Timestamp of the position row itself. Other status timestamps must not
    /// be used to infer location freshness for physical commands.
    var locationUpdatedAt: Date? = nil
    var firmware: String?
    var packTempMaxC: Double? = nil
    var packTempMinC: Double? = nil
    var energyRemainingKwh: Double? = nil
    var chargePortDoorOpen: Bool? = nil
    var chargePortLatch: String? = nil
    var tpms: TirePressures? = nil
    var telemetryFreshness: TelemetryFreshness? = nil
    /// Live charging session (newer servers): energy since the session began,
    /// the charger's voltage and current, Tesla's raw cable type
    /// ("CableTypeSAE", ...), and the session id for `charge(id:)`.
    var chargeEnergyAddedKwh: Double? = nil
    var chargerVoltage: Double? = nil
    var chargerCurrentA: Double? = nil
    var fastCharger: Bool? = nil
    var chargeCableType: String? = nil
    var chargeStartedAt: Date? = nil
    /// False when the telemetry session began mid-charge (resumed after a gap, or joined late).
    var chargeStartObserved: Bool? = nil
    var activeChargeId: Int? = nil
    /// When the car expects to reach its limit, dated from its own estimate
    /// (newer servers); `minutesToFull` is what remains of it at `updatedAt`.
    var chargeReadyAt: Date? = nil
    /// Gear, speed and power on the road (newer servers); see `LiveDrive`.
    var liveDrive: LiveDrive? = nil

    var isCharging: Bool { chargingState == .charging || (chargingState == nil && state == .charging) }
}

/// What the car is doing on the road (`docs/API.md`, LiveDrive). Each value
/// says when it was seen and whether it holds now; a malformed value decodes
/// as unknown without failing the status.
struct LiveDrive: Codable, Hashable, Sendable {
    enum Gear: String, Codable, Hashable, Sendable, CaseIterable { case p = "P", r = "R", n = "N", d = "D" }
    struct Reading<Value: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
        var value: Value
        var observedAt: Date
        /// Holds now: from a connected stream, or seen moments ago.
        var current: Bool
        var source: String? = nil
    }
    var gear: Reading<Gear>?
    var speedKph: Reading<Double>?
    /// Battery power: positive drives, negative is regen.
    var powerKw: Reading<Double>?
    /// In R, N or D, the stream has reported no movement since `since`; the
    /// car's average speed since then is below `speedBelowKph`. Not a stop.
    struct Quiet: Codable, Hashable, Sendable {
        var since: Date
        var speedBelowKph: Double
    }
    var quiet: Quiet?

    init(gear: Reading<Gear>? = nil, speedKph: Reading<Double>? = nil, powerKw: Reading<Double>? = nil,
         quiet: Quiet? = nil) {
        self.gear = gear
        self.speedKph = speedKph
        self.powerKw = powerKw
        self.quiet = quiet
    }

    init(from decoder: Decoder) throws {
        let c = try? decoder.container(keyedBy: CodingKeys.self)
        gear = (try? c?.decodeIfPresent(Reading<Gear>.self, forKey: .gear)) ?? nil
        speedKph = (try? c?.decodeIfPresent(Reading<Double>.self, forKey: .speedKph)) ?? nil
        powerKw = (try? c?.decodeIfPresent(Reading<Double>.self, forKey: .powerKw)) ?? nil
        quiet = (try? c?.decodeIfPresent(Quiet.self, forKey: .quiet)) ?? nil
    }
}

struct TireReading: Codable, Hashable, Sendable {
    var pressureBar: Double?
    var updatedAt: Date?
    /// Visual guide only; the door placard is the authority for cold pressure.
    static let lowGuideBar = 2.5
    var isLow: Bool { pressureBar.map { $0 < Self.lowGuideBar } ?? false }
}
struct TirePressures: Codable, Hashable, Sendable {
    var fl: TireReading
    var fr: TireReading
    var rl: TireReading
    var rr: TireReading
}
struct TelemetryFreshness: Codable, Hashable, Sendable {
    var connected: Bool
    var lastSeenAt: Date?
    var recordedAt: [String: Date]
    /// Set on a status shown from this device's saved dashboard (see
    /// `SavedDashboard`): when it was fetched. Never sent by the server.
    var savedAt: Date? = nil
    private enum CodingKeys: String, CodingKey { case connected, lastSeenAt, recordedAt }
    /// "Saved 2 hr. ago · car last seen 14:05": when this device saved it,
    /// and when the car itself was last heard from.
    static func savedLabel(savedAt: Date, carLastSeen: Date?, now: Date = .now) -> String {
        let saved = "Saved \(VoltaFormat.relativeDate(min(savedAt, now), now: now))"
        return carLastSeen.map { "\(saved) · car last seen \(VoltaFormat.dateTime($0))" } ?? saved
    }
    var label: String { label() }
    func label(now: Date = .now) -> String {
        if let savedAt { return Self.savedLabel(savedAt: savedAt, carLastSeen: lastSeenAt, now: now) }
        if connected { return "Telemetry connected" }
        return lastSeenAt.map { "Last telemetry as of \(VoltaFormat.dateTime($0))" } ?? "Telemetry disconnected · no observations yet"
    }
}

enum SummaryRange: String, Codable, Sendable, CaseIterable, Identifiable {
    case today, sevenDays = "7d", thirtyDays = "30d"
    var id: String { rawValue }
}

struct ActivitySummary: Codable, Hashable, Sendable {
    var range: SummaryRange
    var distanceKm: Double
    var driveCount: Int
    var chargeCount: Int
    var energyUsedKwh: Double?
    var efficiencyWhPerKm: Double?
    var energyAddedKwh: Double?
    var chargeCost: Double?
    var currency: String?
    /// Bounds the totals cover and the zone they were computed in; nil on
    /// servers without `tz` support (those count `today` from UTC midnight).
    var periodStart: Date? = nil
    var periodEnd: Date? = nil
    var timeZone: String? = nil
}

enum TimelineKind: String, Codable, Sendable {
    case drive, charge, idle, asleep, offline
}

struct TimelineSegment: Codable, Hashable, Sendable {
    var kind: TimelineKind
    var start: Date
    var end: Date
}

struct Page<T: Codable & Sendable & Hashable>: Codable, Hashable, Sendable {
    var items: [T]
    var nextCursor: String?
}

struct DriveSummary: Codable, Hashable, Sendable, Identifiable {
    var id: Int
    var start: Date
    var end: Date?
    var startAddress: String?
    var endAddress: String?
    var distanceKm: Double
    var durationMin: Double
    var startBatteryLevel: Int?
    var endBatteryLevel: Int?
    var energyUsedKwh: Double?
    var efficiencyWhPerKm: Double?
    var maxSpeedKph: Double?
    var avgSpeedKph: Double?
    var outsideTempAvgC: Double?
    var startCity: String? = nil
    var endCity: String? = nil
    var ratedWhPerKm: Double? = nil
    var electricityRatePerKwh: Double? = nil
    var rateCurrency: String? = nil
    var energySource: String? = nil
    var driveScore: Int? = nil
    /// Compatibility with servers that sent the score under the earlier key.
    var legacyDriveScore: Int? = nil
    var route: [DriveRoutePoint]? = nil
    /// The server's per-component drive score; nil when not sent or all unknown.
    var scoreBreakdown: DriveScoreBreakdown? = nil
    /// Energy recovered by regenerative braking, from the server. Nil means
    /// "not sent", never 0. A malformed value also decodes to nil.
    @Lenient var regenKwh: Double? = nil

    enum CodingKeys: String, CodingKey {
        case id, start, end, startAddress, endAddress, distanceKm, durationMin
        case startBatteryLevel, endBatteryLevel, energyUsedKwh, efficiencyWhPerKm
        case maxSpeedKph, avgSpeedKph, outsideTempAvgC, startCity, endCity, ratedWhPerKm
        case electricityRatePerKwh, rateCurrency, energySource, driveScore, route
        case legacyDriveScore = "efficiencyScore"
        case scoreBreakdown
        case regenKwh
    }
}

/// An optional field that decodes to nil when it is missing, null or malformed,
/// so one bad value never fails the enclosing object (or its page). Encodes
/// nothing when nil. Use with synthesized `Codable`: `@Lenient var x: Double? = nil`.
@propertyWrapper
struct Lenient<Value: Codable & Hashable & Sendable>: Codable, Hashable, Sendable {
    var wrappedValue: Value?

    init(wrappedValue: Value?) { self.wrappedValue = wrappedValue }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        wrappedValue = container.decodeNil() ? nil : try? container.decode(Value.self)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        if let wrappedValue { try container.encode(wrappedValue) } else { try container.encodeNil() }
    }
}

extension KeyedDecodingContainer {
    /// Synthesized `Codable` calls this for `@Lenient` properties: a missing key
    /// or a value of the wrong type is nil rather than an error.
    func decode<V>(_: Lenient<V>.Type, forKey key: Key) throws -> Lenient<V> {
        Lenient(wrappedValue: (try? decodeIfPresent(V.self, forKey: key)) ?? nil)
    }
}

extension KeyedEncodingContainer {
    /// Omits a nil `@Lenient` value instead of writing null.
    mutating func encode<V>(_ value: Lenient<V>, forKey key: Key) throws {
        try encodeIfPresent(value.wrappedValue, forKey: key)
    }
}

/// The four drive score components (`scoreBreakdown`: efficiency, acceleration,
/// speed, smoothness; each 0–100 or null). Out-of-range or malformed values are
/// treated as unknown rather than failing the whole drive.
struct DriveScoreBreakdown: Codable, Hashable, Sendable {
    var efficiency: Int?
    var acceleration: Int?
    var speed: Int?
    var smoothness: Int?

    init(efficiency: Int? = nil, acceleration: Int? = nil, speed: Int? = nil, smoothness: Int? = nil) {
        func valid(_ v: Int?) -> Int? { v.flatMap { (0...100).contains($0) ? $0 : nil } }
        self.efficiency = valid(efficiency)
        self.acceleration = valid(acceleration)
        self.speed = valid(speed)
        self.smoothness = valid(smoothness)
    }

    private enum CodingKeys: String, CodingKey { case efficiency, acceleration, speed, smoothness }

    init(from decoder: Decoder) throws {
        // Supplemental: a non-object or a non-integer component reads as unknown.
        guard let c = try? decoder.container(keyedBy: CodingKeys.self) else { self.init(); return }
        func read(_ key: CodingKeys) -> Int? { (try? c.decodeIfPresent(Int.self, forKey: key)) ?? nil }
        self.init(efficiency: read(.efficiency), acceleration: read(.acceleration), speed: read(.speed), smoothness: read(.smoothness))
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(efficiency, forKey: .efficiency)
        try c.encode(acceleration, forKey: .acceleration)
        try c.encode(speed, forKey: .speed)
        try c.encode(smoothness, forKey: .smoothness)
    }

    var isEmpty: Bool { efficiency == nil && acceleration == nil && speed == nil && smoothness == nil }

    /// Keeps every known component and fills only the unknown ones from `fallback`.
    func filling(from fallback: DriveScoreBreakdown) -> DriveScoreBreakdown {
        DriveScoreBreakdown(efficiency: efficiency ?? fallback.efficiency, acceleration: acceleration ?? fallback.acceleration,
                            speed: speed ?? fallback.speed, smoothness: smoothness ?? fallback.smoothness)
    }
}

struct DriveRoutePoint: Codable, Hashable, Sendable {
    var t: Date
    var latitude: Double
    var longitude: Double
    var routeBreakBefore: Bool? = nil
}

struct DrivePoint: Codable, Hashable, Sendable {
    var t: Date
    var latitude: Double
    var longitude: Double
    var speedKph: Double?
    var powerKw: Double?
    var elevationM: Double?
    var batteryLevel: Int?
    /// True when the receiver says this sample begins after a known stream gap.
    /// Optional keeps old `path` payloads source-compatible.
    var routeBreakBefore: Bool? = nil
}

/// Fleet Telemetry stays separate from TeslaMate's historical path/samples.
/// A sample may contain a slow signal without a position; nil remains unknown.
struct FleetTelemetrySample: Codable, Hashable, Sendable {
    var t: Date
    var latitude: Double?
    var longitude: Double?
    var speedKph: Double?
    var powerKw: Double?
    var elevationM: Double?
    var batteryLevel: Double?
    var energyRemainingKwh: Double?
    var batteryTempMinC: Double?
    var batteryTempMaxC: Double?
    var insideTempC: Double?
    var outsideTempC: Double?
    var voltage: Double?
    var currentA: Double?
    var ratedRangeKm: Double?
    var longitudinalAccelerationMps2: Double? = nil
    var lateralAccelerationMps2: Double? = nil
    var routeBreakBefore: Bool
    /// Tesla field names that were reported but rejected/conflicted at `t`.
    /// Absent on older servers means no explicit invalid-field evidence.
    var invalidFields: [String] = []
}

extension FleetTelemetrySample {
    private enum CodingKeys: String, CodingKey {
        case t, latitude, longitude, speedKph, powerKw, elevationM, batteryLevel, energyRemainingKwh
        case batteryTempMinC, batteryTempMaxC, insideTempC, outsideTempC, voltage, currentA, ratedRangeKm
        case longitudinalAccelerationMps2, lateralAccelerationMps2
        case routeBreakBefore, invalidFields
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        t = try c.decode(Date.self, forKey: .t)
        latitude = try c.decodeIfPresent(Double.self, forKey: .latitude)
        longitude = try c.decodeIfPresent(Double.self, forKey: .longitude)
        speedKph = try c.decodeIfPresent(Double.self, forKey: .speedKph)
        powerKw = try c.decodeIfPresent(Double.self, forKey: .powerKw)
        elevationM = try c.decodeIfPresent(Double.self, forKey: .elevationM)
        batteryLevel = try c.decodeIfPresent(Double.self, forKey: .batteryLevel)
        energyRemainingKwh = try c.decodeIfPresent(Double.self, forKey: .energyRemainingKwh)
        batteryTempMinC = try c.decodeIfPresent(Double.self, forKey: .batteryTempMinC)
        batteryTempMaxC = try c.decodeIfPresent(Double.self, forKey: .batteryTempMaxC)
        insideTempC = try c.decodeIfPresent(Double.self, forKey: .insideTempC)
        outsideTempC = try c.decodeIfPresent(Double.self, forKey: .outsideTempC)
        voltage = try c.decodeIfPresent(Double.self, forKey: .voltage)
        currentA = try c.decodeIfPresent(Double.self, forKey: .currentA)
        ratedRangeKm = try c.decodeIfPresent(Double.self, forKey: .ratedRangeKm)
        longitudinalAccelerationMps2 = try c.decodeIfPresent(Double.self, forKey: .longitudinalAccelerationMps2)
        lateralAccelerationMps2 = try c.decodeIfPresent(Double.self, forKey: .lateralAccelerationMps2)
        routeBreakBefore = try c.decodeIfPresent(Bool.self, forKey: .routeBreakBefore) ?? false
        invalidFields = try c.decodeIfPresent([String].self, forKey: .invalidFields) ?? []
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(t, forKey: .t)
        try c.encodeIfPresent(latitude, forKey: .latitude)
        try c.encodeIfPresent(longitude, forKey: .longitude)
        try c.encodeIfPresent(speedKph, forKey: .speedKph)
        try c.encodeIfPresent(powerKw, forKey: .powerKw)
        try c.encodeIfPresent(elevationM, forKey: .elevationM)
        try c.encodeIfPresent(batteryLevel, forKey: .batteryLevel)
        try c.encodeIfPresent(energyRemainingKwh, forKey: .energyRemainingKwh)
        try c.encodeIfPresent(batteryTempMinC, forKey: .batteryTempMinC)
        try c.encodeIfPresent(batteryTempMaxC, forKey: .batteryTempMaxC)
        try c.encodeIfPresent(insideTempC, forKey: .insideTempC)
        try c.encodeIfPresent(outsideTempC, forKey: .outsideTempC)
        try c.encodeIfPresent(voltage, forKey: .voltage)
        try c.encodeIfPresent(currentA, forKey: .currentA)
        try c.encodeIfPresent(ratedRangeKm, forKey: .ratedRangeKm)
        try c.encodeIfPresent(longitudinalAccelerationMps2, forKey: .longitudinalAccelerationMps2)
        try c.encodeIfPresent(lateralAccelerationMps2, forKey: .lateralAccelerationMps2)
        try c.encode(routeBreakBefore, forKey: .routeBreakBefore)
        if !invalidFields.isEmpty { try c.encode(invalidFields, forKey: .invalidFields) }
    }
}

struct FleetTelemetryGap: Codable, Hashable, Sendable {
    var start: Date
    var end: Date
    var reason: String
}

/// Coverage of one numeric field before the server's bounded response is
/// downsampled. `returnedSampleCount` is the number of values the client can
/// actually draw or analyse; the other fields describe the complete source.
struct FleetTelemetryMetricCoverage: Codable, Hashable, Sendable {
    var start: Date
    var end: Date
    var sourceSampleCount: Int
    var returnedSampleCount: Int
    /// Null for a zero-duration session; density is undefined, not zero.
    var densityPerMinute: Double?
    var maxIntervalSeconds: Double?
    var returnedMaxIntervalSeconds: Double? = nil
    var gapCount: Int
    var downsampled: Bool
    /// True when the bounded gaps array omitted a known gap intersecting this
    /// metric's span. Metric values are downsampled across the whole session,
    /// never prefix-truncated.
    var truncated: Bool
}

struct FleetTelemetryCoverage: Codable, Hashable, Sendable {
    var sessionStart: Date
    var sessionEnd: Date
    var sampleStart: Date
    var sampleEnd: Date
    var sourceSampleCount: Int
    var returnedSampleCount: Int
    /// Keys are FleetTelemetrySample JSON fields (`speedKph`, `powerKw`, ...).
    var metrics: [String: FleetTelemetryMetricCoverage]
}

struct FleetTelemetrySeries: Codable, Hashable, Sendable {
    var source: String
    var samples: [FleetTelemetrySample]
    var gaps: [FleetTelemetryGap]
    /// Absent on older servers. Without it the client keeps complete legacy
    /// history rather than guessing that a telemetry fragment is better.
    var coverage: FleetTelemetryCoverage? = nil
    var downsampled: Bool = false
    var truncated: Bool

    private enum CodingKeys: String, CodingKey { case source, samples, gaps, coverage, downsampled, truncated }

    init(source: String, samples: [FleetTelemetrySample], gaps: [FleetTelemetryGap],
         coverage: FleetTelemetryCoverage? = nil, downsampled: Bool = false, truncated: Bool) {
        self.source = source
        self.samples = samples
        self.gaps = gaps
        self.coverage = coverage
        self.downsampled = downsampled
        self.truncated = truncated
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        source = try c.decode(String.self, forKey: .source)
        samples = try c.decode([FleetTelemetrySample].self, forKey: .samples)
        gaps = try c.decode([FleetTelemetryGap].self, forKey: .gaps)
        coverage = try c.decodeIfPresent(FleetTelemetryCoverage.self, forKey: .coverage)
        downsampled = try c.decodeIfPresent(Bool.self, forKey: .downsampled) ?? false
        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
    }
}

struct DriveDetail: Codable, Hashable, Sendable {
    var summary: DriveSummary
    var path: [DrivePoint]
    var elevationGainM: Double?
    var telemetry: FleetTelemetrySeries?
    /// Total descent over the drive, from the server. Nil means "not sent".
    var elevationLossM: Double? = nil
    /// Extrema from the full offline terrain profile, before chart thinning.
    var elevationMinM: Double? = nil
    var elevationMaxM: Double? = nil
    /// Server-built step series for the detail charts. Nil on older servers;
    /// the app then builds the same series from `path` and `telemetry`.
    var charts: DriveCharts? = nil

    // The API flattens summary fields into the detail object.
    init(summary: DriveSummary, path: [DrivePoint], elevationGainM: Double?, telemetry: FleetTelemetrySeries? = nil,
         elevationLossM: Double? = nil, charts: DriveCharts? = nil, elevationMinM: Double? = nil, elevationMaxM: Double? = nil) {
        self.summary = summary; self.path = path; self.elevationGainM = elevationGainM; self.telemetry = telemetry
        self.elevationLossM = elevationLossM; self.charts = charts
        self.elevationMinM = elevationMinM; self.elevationMaxM = elevationMaxM
    }
    private enum Keys: String, CodingKey { case path, elevationGainM, telemetry, elevationLossM, charts, elevationMinM, elevationMaxM }
    init(from decoder: Decoder) throws {
        summary = try DriveSummary(from: decoder)
        let c = try decoder.container(keyedBy: Keys.self)
        path = try c.decode([DrivePoint].self, forKey: .path)
        elevationGainM = try c.decodeIfPresent(Double.self, forKey: .elevationGainM)
        // Telemetry is supplemental. An incompatible or malformed block must
        // not discard the successfully decoded legacy detail.
        telemetry = try? c.decodeIfPresent(FleetTelemetrySeries.self, forKey: .telemetry)
        elevationLossM = (try? c.decodeIfPresent(Double.self, forKey: .elevationLossM)) ?? nil
        charts = (try? c.decodeIfPresent(DriveCharts.self, forKey: .charts)) ?? nil
        elevationMinM = (try? c.decodeIfPresent(Double.self, forKey: .elevationMinM)) ?? nil
        elevationMaxM = (try? c.decodeIfPresent(Double.self, forKey: .elevationMaxM)) ?? nil
    }
    func encode(to encoder: Encoder) throws {
        try summary.encode(to: encoder)
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(path, forKey: .path)
        try c.encodeIfPresent(elevationGainM, forKey: .elevationGainM)
        try c.encodeIfPresent(telemetry, forKey: .telemetry)
        try c.encodeIfPresent(elevationLossM, forKey: .elevationLossM)
        try c.encodeIfPresent(elevationMinM, forKey: .elevationMinM)
        try c.encodeIfPresent(elevationMaxM, forKey: .elevationMaxM)
        try c.encodeIfPresent(charts, forKey: .charts)
    }
}

/// Step series for the drive detail charts. Each series is seeded at `start`,
/// holds its value until the next change and runs to `end`; points appear only
/// where the value changes.
struct DriveCharts: Codable, Hashable, Sendable {
    struct Point: Codable, Hashable, Sendable {
        var t: Date
        var v: Double
    }
    var start: Date
    var end: Date
    /// Keyed by metric (`DriveChartMetric.rawValue`), e.g. "speedKph".
    var series: [String: [Point]]
}

struct ChargeSummary: Codable, Hashable, Sendable, Identifiable {
    var id: Int
    var start: Date
    var end: Date?
    var address: String?
    var placeName: String?
    var energyAddedKwh: Double?
    var energyUsedKwh: Double?
    var startBatteryLevel: Int?
    var endBatteryLevel: Int?
    var durationMin: Double
    var maxPowerKw: Double?
    var fastCharger: Bool
    var cost: Double?
    var currency: String?
    var outsideTempAvgC: Double?
    /// Optional; added by a server follow-up. Absent means "not sent", not 0,0.
    var latitude: Double? = nil
    var longitude: Double? = nil
    /// Optional; newer servers only. "fleet_telemetry" or "teslamate". Fleet
    /// Telemetry sessions may use negative ids.
    var source: String? = nil
    var avgPowerKw: Double? = nil
    /// Recorded locality from the server; the app never geocodes.
    var city: String? = nil
    var street: String? = nil
    /// Measured energy drawn from the charger. Absent means "not measured".
    var energyFromGridKwh: Double? = nil
    /// DC network brand TeslaMate recorded (e.g. "Tesla"); newer servers only.
    var fastChargerBrand: String? = nil
}

/// A charging session from Tesla's bills (`/vehicles/{id}/tesla-charging-sessions`):
/// energy is what Tesla billed, not energy added to the battery.
struct BilledCharge: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var site: String?
    var startedAt: Date?
    var endedAt: Date?
    var billedEnergyKwh: Double?
    /// Null when the session's fees don't share one currency.
    var currency: String?
    var totalDue: Double?

    /// The total Tesla charged; unknown without its currency.
    var price: (amount: Double, currency: String)? {
        guard let totalDue, let currency else { return nil }
        return (totalDue, currency)
    }
}

struct ChargeSample: Codable, Hashable, Sendable {
    var t: Date
    var batteryLevel: Int?
    var powerKw: Double?
    var voltage: Double?
    var currentA: Double?
    var ratedRangeKm: Double?
}

struct ChargeDetail: Codable, Hashable, Sendable {
    var summary: ChargeSummary
    var samples: [ChargeSample]
    var efficiency: Double?
    var telemetry: FleetTelemetrySeries?

    init(summary: ChargeSummary, samples: [ChargeSample], efficiency: Double?, telemetry: FleetTelemetrySeries? = nil) {
        self.summary = summary; self.samples = samples; self.efficiency = efficiency; self.telemetry = telemetry
    }
    private enum Keys: String, CodingKey { case samples, efficiency, telemetry }
    init(from decoder: Decoder) throws {
        summary = try ChargeSummary(from: decoder)
        let c = try decoder.container(keyedBy: Keys.self)
        samples = try c.decode([ChargeSample].self, forKey: .samples)
        efficiency = try c.decodeIfPresent(Double.self, forKey: .efficiency)
        // Telemetry is supplemental. An incompatible or malformed block must
        // not discard the successfully decoded legacy detail.
        telemetry = try? c.decodeIfPresent(FleetTelemetrySeries.self, forKey: .telemetry)
    }
    func encode(to encoder: Encoder) throws {
        try summary.encode(to: encoder)
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(samples, forKey: .samples)
        try c.encodeIfPresent(efficiency, forKey: .efficiency)
        try c.encodeIfPresent(telemetry, forKey: .telemetry)
    }
}

struct IdleSummary: Codable, Hashable, Sendable, Identifiable {
    var id: Int
    var start: Date
    var end: Date?
    var address: String?
    var placeName: String?
    var durationMin: Double
    var startBatteryLevel: Int?
    var endBatteryLevel: Int?
    var rangeLostKm: Double?
    var energyLostKwh: Double?
    var sentryMinutes: Double?
    var climateMinutes: Double?
    var asleepMinutes: Double?
    /// Optional; added by a server follow-up. Absent means "not sent", not 0,0.
    var latitude: Double? = nil
    var longitude: Double? = nil
    /// Town and "123 Main St" from the recorded address; optional server follow-up.
    var city: String? = nil
    var street: String? = nil
}

struct BatteryHealthPoint: Codable, Hashable, Sendable {
    var date: Date
    var ratedRangeAt100Km: Double
    var capacityKwh: Double?
}

struct BatteryHealth: Codable, Hashable, Sendable {
    var capacityNewKwh: Double?
    var capacityNowKwh: Double?
    var healthPercent: Double?
    var ratedRangeAt100Km: Double?
    var history: [BatteryHealthPoint]
    var avgIdleDrainPctPerDay: Double?
}

enum MileageBucketSize: String, Codable, Sendable, CaseIterable {
    case day, week, month
}

struct MileageBucket: Codable, Hashable, Sendable {
    var start: Date
    var distanceKm: Double
    var driveCount: Int
    var energyUsedKwh: Double?
}

struct FirmwareUpdate: Codable, Hashable, Sendable {
    var version: String
    var installedAt: Date
    var previousVersion: String?
}

struct Place: Codable, Hashable, Sendable, Identifiable {
    var id: Int
    var name: String
    var latitude: Double
    var longitude: Double
    var radiusM: Double?
    var costPerKwh: Double?
}

struct DateRange: Hashable, Sendable {
    var from: Date?
    var to: Date?
}

// Health is unauthenticated; lastDataAt remains optional when no data exists.
struct HealthResponse: Codable, Hashable, Sendable {
    var ok: Bool
    var version: String
    var teslamate: TeslaMateHealth
}
struct TeslaMateHealth: Codable, Hashable, Sendable {
    var reachable: Bool
    var lastDataAt: Date?
}
