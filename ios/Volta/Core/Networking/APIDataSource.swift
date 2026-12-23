import Foundation
import CryptoKit
import Synchronization

/// The HTTPS Volta endpoint. Redirects are rejected so tokens cannot cross hosts.
struct APIDataSource: VoltaDataSource {
    let baseURL: URL
    private let token: String
    private let session: URLSession
    private let commandSession: URLSession
    private let onUnauthorized: @Sendable () async -> Void
    /// Shared by every copy of this source; see `invalidateCommands()`.
    private let commandGate = CommandGate()
    /// Test hook: runs just before a command request is started.
    private let willStartCommand: (@Sendable () -> Void)?

    init(baseURL: URL, token: String, session: URLSession? = nil, commandSession: URLSession? = nil,
         willStartCommand: (@Sendable () -> Void)? = nil,
         onUnauthorized: @escaping @Sendable () async -> Void = {}) {
        self.baseURL = baseURL
        self.token = token
        self.session = session ?? Self.sharedSession
        self.commandSession = commandSession ?? session ?? Self.sharedCommandSession
        self.willStartCommand = willStartCommand
        self.onUnauthorized = onUnauthorized
    }

    /// Called when the app stops using this source (disconnect, re-pair,
    /// demo mode). From then on it refuses to start any vehicle command, for
    /// every caller and every copy, even one already on its way here. Reads
    /// are unaffected.
    func invalidateCommands() { commandGate.close() }
    var acceptsCommands: Bool { commandGate.isOpen }

    static func validatedServerURL(_ text: String) throws -> URL {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme?.lowercased() == "https", let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/" else {
            throw VoltaError.transport("Enter an HTTPS server address without a path, credentials, or query.")
        }
        return url
    }

    static func makeDecoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        let ordinary = Date.ISO8601FormatStyle()
        decoder.dateDecodingStrategy = .custom { decoder in
            let value = try decoder.singleValueContainer().decode(String.self)
            guard let date = (try? fractional.parse(value)) ?? (try? ordinary.parse(value)) else {
                throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Invalid ISO-8601 timestamp"))
            }
            return date
        }
        return decoder
    }

    private static let sharedSession = makeSession()
    private static let sharedCommandSession = makeCommandSession()

    private static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 60
        config.urlCache = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    private static func makeCommandSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 90
        config.timeoutIntervalForResource = 90
        config.urlCache = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    private struct ErrorEnvelope: Decodable { let error: Payload; struct Payload: Decodable { let code: String; let message: String } }
    private struct CommandEnvelope: Decodable { let ok: Bool; let command: String; let requestId: String }

    private func request(_ path: String, query: [URLQueryItem] = [], method: String = "GET", body: Data? = nil, authenticated: Bool = true) async throws -> Data {
        _ = try Self.validatedServerURL(baseURL.absoluteString)
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.path = "/v1/" + path
        components.queryItems = query.isEmpty ? nil : query
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let url = components.url else { throw VoltaError.transport("Invalid request URL.") }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if authenticated { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        do {
            let (data, response) = try await session.data(for: request)
            guard let response = response as? HTTPURLResponse else { throw VoltaError.transport("Invalid server response.") }
            if response.statusCode == 401 && authenticated {
                await onUnauthorized()
                throw VoltaError.unauthorized
            }
            guard (200..<300).contains(response.statusCode) else {
                let error = try? Self.makeDecoder().decode(ErrorEnvelope.self, from: data)
                if response.statusCode == 404 { throw VoltaError.notFound }
                if response.statusCode == 501, error?.error.code == "commands_unavailable" { throw VoltaError.commandsUnavailable }
                throw VoltaError.server(code: error?.error.code ?? "http_\(response.statusCode)", message: error?.error.message ?? "The server returned HTTP \(response.statusCode).")
            }
            return data
        } catch let error as VoltaError { throw error }
        catch is CancellationError { throw CancellationError() }
        catch let error as URLError where error.code == .cancelled { throw CancellationError() }
        catch let error as URLError { throw VoltaError.unreachable(error.localizedDescription) }
        catch { throw VoltaError.transport(error.localizedDescription) }
    }
    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        let data = try await request(path, query: query)
        do { return try Self.makeDecoder().decode(T.self, from: data) }
        catch { throw VoltaError.transport("The server response could not be decoded.") }
    }
    private func listQuery(_ range: DateRange, _ cursor: String?) -> [URLQueryItem] {
        var query = [URLQueryItem(name: "limit", value: "100")]
        let formatter = ISO8601DateFormatter()
        if let from = range.from { query.append(URLQueryItem(name: "from", value: formatter.string(from: from))) }
        if let to = range.to { query.append(URLQueryItem(name: "to", value: formatter.string(from: to))) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return query
    }
    static func pair(baseURL: URL, code: String, deviceName: String, session: URLSession? = nil) async throws -> PairResponse {
        let body = try JSONEncoder().encode(["code": code, "deviceName": deviceName])
        let source = APIDataSource(baseURL: baseURL, token: "", session: session)
        let data = try await source.request("auth/pair", method: "POST", body: body, authenticated: false)
        do { return try makeDecoder().decode(PairResponse.self, from: data) }
        catch { throw VoltaError.transport("The pairing response could not be decoded.") }
    }
    /// Exchanges Apple's identity token for a device token. The server accepts only an enrolled Apple Account.
    static func signInWithApple(baseURL: URL, identityToken: String, deviceName: String, session: URLSession? = nil) async throws -> PairResponse {
        let body = try JSONEncoder().encode(["identityToken": identityToken, "deviceName": deviceName])
        let source = APIDataSource(baseURL: baseURL, token: "", session: session)
        let data: Data
        do { data = try await source.request("auth/apple", method: "POST", body: body, authenticated: false) }
        // A server older than this route has no such path, or asks for a device
        // token first; a current one without APPLE_BUNDLE_ID says so with 501.
        catch VoltaError.notFound, VoltaError.server(code: "unauthorized", message: _),
              VoltaError.server(code: "apple_sign_in_unavailable", message: _) {
            throw VoltaError.appleSignInUnavailable
        }
        do { return try makeDecoder().decode(PairResponse.self, from: data) }
        catch { throw VoltaError.transport("The sign-in response could not be decoded.") }
    }
    /// Servers that predate Sign in with Apple have no such route, which means unavailable.
    func appleSignInStatus() async throws -> AppleSignInStatus {
        do { return try await get("auth/apple") }
        catch VoltaError.notFound { return AppleSignInStatus(available: false, linked: false) }
    }
    /// Enrolls the Apple Account behind `identityToken`, so it can sign in on other devices.
    func linkAppleID(identityToken: String) async throws {
        _ = try await request("auth/apple/link", method: "POST", body: try JSONEncoder().encode(["identityToken": identityToken]))
    }
    func health() async throws -> HealthResponse {
        let data = try await request("health", authenticated: false)
        do { return try Self.makeDecoder().decode(HealthResponse.self, from: data) }
        catch { throw VoltaError.transport("The health response could not be decoded.") }
    }
    func me() async throws -> Device { try await get("me") }
    func revoke() async throws { _ = try await request("me", method: "DELETE") }
    func vehicles() async throws -> [Vehicle] { try await get("vehicles") }
    func status(vehicleID: Int) async throws -> VehicleStatus { try await get("vehicles/\(vehicleID)/status") }
    func summary(vehicleID: Int, range: SummaryRange) async throws -> ActivitySummary {
        var query = [URLQueryItem(name: "range", value: range.rawValue)]
        if let tz = Self.summaryTimeZone() { query.append(.init(name: "tz", value: tz)) }
        return try await get("vehicles/\(vehicleID)/summary", query: query)
    }
    /// `tz` for `/summary`: the device's IANA zone, so `today` starts at local
    /// midnight (servers predating the parameter ignore it). Zones without an
    /// IANA name (fixed offsets) are omitted; the server then uses UTC.
    static func summaryTimeZone(_ zone: TimeZone = .current) -> String? {
        TimeZone.knownTimeZoneIdentifiers.contains(zone.identifier) ? zone.identifier : nil
    }
    /// Days are the device's local days (`tz`), like `/summary`.
    func tireHistory(vehicleID: Int, range: DateRange) async throws -> TirePressureHistory {
        let formatter = ISO8601DateFormatter()
        var query: [URLQueryItem] = []
        if let from = range.from { query.append(.init(name: "from", value: formatter.string(from: from))) }
        if let to = range.to { query.append(.init(name: "to", value: formatter.string(from: to))) }
        if let tz = Self.summaryTimeZone() { query.append(.init(name: "tz", value: tz)) }
        return try await get("vehicles/\(vehicleID)/tires", query: query)
    }
    func timeline(vehicleID: Int, hours: Int) async throws -> [TimelineSegment] { try await get("vehicles/\(vehicleID)/timeline", query: [.init(name: "hours", value: String(hours))]) }
    func drives(vehicleID: Int, range: DateRange, cursor: String?) async throws -> Page<DriveSummary> { try await get("vehicles/\(vehicleID)/drives", query: listQuery(range, cursor)) }
    func drive(id: Int) async throws -> DriveDetail { try await get("drives/\(id)") }
    func charges(vehicleID: Int, range: DateRange, cursor: String?) async throws -> Page<ChargeSummary> { try await get("vehicles/\(vehicleID)/charges", query: listQuery(range, cursor)) }
    func charge(id: Int) async throws -> ChargeDetail { try await get("charges/\(id)") }
    func billedCharges(vehicleID: Int, cursor: String?) async throws -> Page<BilledCharge> {
        try await get("vehicles/\(vehicleID)/tesla-charging-sessions",
                      query: [.init(name: "limit", value: "50")] + (cursor.map { [.init(name: "cursor", value: $0)] } ?? []))
    }
    func idles(vehicleID: Int, range: DateRange, cursor: String?) async throws -> Page<IdleSummary> { try await get("vehicles/\(vehicleID)/idles", query: listQuery(range, cursor) + [.init(name: "minMinutes", value: "10")]) }
    func battery(vehicleID: Int) async throws -> BatteryHealth { try await get("vehicles/\(vehicleID)/battery") }
    func mileage(vehicleID: Int, bucket: MileageBucketSize) async throws -> [MileageBucket] { try await get("vehicles/\(vehicleID)/mileage", query: [.init(name: "bucket", value: bucket.rawValue)]) }
    func firmware(vehicleID: Int) async throws -> [FirmwareUpdate] { try await get("vehicles/\(vehicleID)/firmware") }
    func places(vehicleID: Int) async throws -> [Place] { try await get("vehicles/\(vehicleID)/places") }
    var commandBackendID: String {
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)
        let scheme = components?.scheme?.lowercased()
        let host = components?.host?.lowercased()
        components?.scheme = scheme
        components?.host = host
        components?.path = ""
        components?.query = nil
        components?.fragment = nil
        let normalized = components?.url?.absoluteString ?? baseURL.absoluteString
        let digest = SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
        return "\(normalized)#device:\(digest)"
    }
    func commandCapabilities(vehicleID: Int) async throws -> VehicleCommandCapabilities {
        try await get("vehicles/\(vehicleID)/commands")
    }
    func command(vehicleID: Int, command: VehicleCommand, intentID: UUID) async throws -> VehicleCommandResult {
        let body: Data
        do { body = try command.encodedBody() }
        catch {
            throw VehicleCommandFailure(status: nil, code: "invalid_params", requestID: nil,
                                        retryAfter: nil, replayed: false)
        }
        _ = try Self.validatedServerURL(baseURL.absoluteString)
        var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false)!
        components.path = "/v1/vehicles/\(vehicleID)/commands/\(command.name)"
        guard let url = components.url else {
            throw VehicleCommandFailure(status: nil, code: "invalid_command", requestID: nil,
                                        retryAfter: nil, replayed: false)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(intentID.uuidString, forHTTPHeaderField: "Idempotency-Key")
        request.timeoutInterval = 90
        willStartCommand?()
        do {
            let (data, rawResponse) = try await startCommand(request)
            guard let response = rawResponse as? HTTPURLResponse else {
                throw VehicleCommandFailure(status: nil, code: "command_outcome_unknown", requestID: nil,
                                            retryAfter: nil, replayed: false)
            }
            let replayed = response.value(forHTTPHeaderField: "Idempotency-Replayed")?.lowercased() == "true"
            let retryAfter = response.value(forHTTPHeaderField: "Retry-After")
            guard (200..<300).contains(response.statusCode) else {
                let envelope = try? Self.makeDecoder().decode(ErrorEnvelope.self, from: data)
                throw VehicleCommandFailure(status: response.statusCode,
                                            code: envelope?.error.code ?? "command_outcome_unknown",
                                            requestID: Self.requestID(in: data), retryAfter: retryAfter,
                                            replayed: replayed)
            }
            guard let envelope = try? Self.makeDecoder().decode(CommandEnvelope.self, from: data), envelope.ok,
                  envelope.command == command.name, Self.validRequestID(envelope.requestId) else {
                throw VehicleCommandFailure(status: response.statusCode, code: "command_outcome_unknown",
                                            requestID: Self.requestID(in: data), retryAfter: retryAfter,
                                            replayed: replayed)
            }
            return VehicleCommandResult(command: envelope.command, requestID: envelope.requestId, replayed: replayed)
        } catch let failure as VehicleCommandFailure {
            throw failure
        } catch {
            // Once a physical-command POST begins, transport and cancellation
            // cannot prove whether Tesla acted. Preserve the same saved intent.
            throw VehicleCommandFailure(status: nil, code: "command_outcome_unknown", requestID: nil,
                                        retryAfter: nil, replayed: false)
        }
    }

    /// Starts the POST only while the gate is open and the Swift task isn't
    /// cancelled. One atomic decision under the gate's lock (which
    /// `invalidateCommands()` takes) and the task's lock (which cancellation
    /// takes): the request is created, registered and only then resumed, or
    /// never created at all.
    private func startCommand(_ request: URLRequest) async throws -> (Data, URLResponse) {
        let running = RunningTask()
        let startGate = CommandStartGate.current
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(Data, URLResponse), any Error>) in
                let started = commandGate.whileOpen {
                    running.startUnlessCancelled(or: startGate) {
                        commandSession.dataTask(with: request) { data, response, error in
                            if let error { continuation.resume(throwing: error) }
                            else if let data, let response { continuation.resume(returning: (data, response)) }
                            else { continuation.resume(throwing: URLError(.badServerResponse)) }
                        }
                    }
                }
                switch started {
                case true?: break
                case false?:
                    continuation.resume(throwing: VehicleCommandFailure(status: nil, code: "cancelled_before_send", requestID: nil,
                                                                        retryAfter: nil, replayed: false))
                case nil:
                    continuation.resume(throwing: VehicleCommandFailure(status: nil, code: "connection_changed", requestID: nil,
                                                                        retryAfter: nil, replayed: false))
                }
            }
        } onCancel: {
            running.cancel()
        }
    }

    private static func requestID(in data: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return object["requestId"] as? String
    }

    private static func validRequestID(_ value: String) -> Bool {
        (1...128).contains(value.count) && value.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) || $0 == "_" || $0 == "-"
        }
    }
}

extension APIDataSource: TeslaAccountClient {
    func teslaStatus() async throws -> TeslaStatus { try await get("tesla/status") }
    func startTeslaLink() async throws -> TeslaLinkStart {
        try decodeTesla(try await request("tesla/link", method: "POST", body: Data("{}".utf8)))
    }
    func completeTeslaLink(callbackURL: URL) async throws -> TeslaStatus {
        let encoder = JSONEncoder(); encoder.outputFormatting = .withoutEscapingSlashes
        let body = try encoder.encode(["callbackUrl": callbackURL.absoluteString])
        return try decodeTesla(try await request("tesla/link/complete", method: "POST", body: body))
    }
    func cancelTeslaLink() async throws { _ = try await request("tesla/link", method: "DELETE") }
    func disconnectTesla() async throws { _ = try await request("tesla/account", method: "DELETE") }
    private func decodeTesla<T: Decodable>(_ data: Data) throws -> T {
        do { return try Self.makeDecoder().decode(T.self, from: data) }
        catch { throw VoltaError.transport("The server response could not be decoded.") }
    }
}

/// Whether a data source may still start vehicle commands.
final class CommandGate: Sendable {
    private let open = Mutex(true)

    var isOpen: Bool { open.withLock { $0 } }
    func close() { open.withLock { $0 = false } }

    /// Runs `body` only while open, holding the lock `close()` takes; nil
    /// when closed.
    func whileOpen<Result: Sendable>(_ body: () -> Result) -> Result? {
        open.withLock { isOpen in isOpen ? body() : nil }
    }
}

/// The command request, so cancelling the Swift task cancels it.
private final class RunningTask: Sendable {
    private let state = Mutex<(task: URLSessionDataTask?, cancelled: Bool)>((nil, false))

    /// Creates, registers and resumes the task under the lock `cancel()`
    /// takes. Returns false, creating nothing, if already cancelled, or if
    /// whoever holds `gate` took the request back first.
    func startUnlessCancelled(or gate: CommandStartGate?, _ make: () -> URLSessionDataTask) -> Bool {
        state.withLock { state in
            guard !state.cancelled, gate?.begin() ?? true else { return false }
            let task = make()
            state.task = task
            task.resume()
            return true
        }
    }

    func cancel() {
        let task = state.withLock { state in state.cancelled = true; return state.task }
        task?.cancel()
    }
}

/// Lets the caller that asked for a vehicle command take it back until the
/// request actually starts, from outside the task that sends it (an intent
/// hands its send to a task that outlives it). `begin()` and `abandon()`
/// share one lock, so exactly one of them wins: an abandoned request is never
/// created, and a started one runs to its answer. Bound for a send with
/// `CommandStartGate.$current.withValue(gate) { … }`.
final class CommandStartGate: Sendable {
    @TaskLocal static var current: CommandStartGate?

    private enum State { case waiting, started, abandoned }
    private let state = Mutex(State.waiting)

    init() {}

    /// Claims the start; false when the request was taken back first.
    func begin() -> Bool {
        state.withLock { state in
            if state == .waiting { state = .started }
            return state == .started
        }
    }

    /// Takes the request back unless it already started. True when nothing
    /// was or will be sent through this gate.
    @discardableResult
    func abandon() -> Bool {
        state.withLock { state in
            if state == .waiting { state = .abandoned }
            return state == .abandoned
        }
    }

    var wasAbandoned: Bool { state.withLock { $0 == .abandoned } }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) { completionHandler(nil) }
}

extension APIDataSource {
    func service(vehicleID: Int) async throws -> ServiceState { try await get("vehicles/\(vehicleID)/service") }
    func addService(vehicleID: Int, item: ServiceItemInput) async throws {
        _ = try await request("vehicles/\(vehicleID)/service", method: "POST", body: JSONEncoder().encode(item))
    }
    func completeService(vehicleID: Int, itemID: String, event: ServiceEventInput) async throws {
        let encoder = JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
        _ = try await request("vehicles/\(vehicleID)/service/\(itemID)/events", method: "POST", body: encoder.encode(event))
    }
    func updateService(vehicleID: Int, itemID: String, item: ServiceItemInput) async throws {
        _ = try await request("vehicles/\(vehicleID)/service/\(itemID)", method: "PATCH", body: JSONEncoder().encode(item))
    }
    func deleteService(vehicleID: Int, itemID: String) async throws {
        _ = try await request("vehicles/\(vehicleID)/service/\(itemID)", method: "DELETE")
    }
    func updateServiceEvent(vehicleID: Int, eventID: String, event: ServiceEventInput) async throws {
        let encoder=JSONEncoder(); encoder.dateEncodingStrategy = .iso8601
        _ = try await request("vehicles/\(vehicleID)/service-events/\(eventID)", method: "PATCH", body: encoder.encode(event))
    }
    func deleteServiceEvent(vehicleID: Int, eventID: String) async throws {
        _ = try await request("vehicles/\(vehicleID)/service-events/\(eventID)", method: "DELETE")
    }
    func chargerLocations(vehicleID: Int) async throws -> [ChargerLocation] { try await get("vehicles/\(vehicleID)/charger-locations") }
    func chargerSessions(vehicleID: Int, locationID: String, cursor: String?) async throws -> Page<ChargeSummary> {
        try await get("vehicles/\(vehicleID)/charger-locations/\(locationID)/sessions", query: cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? [])
    }
}
