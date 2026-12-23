# volta-api v1 contract

Base URL: `https://<ubuntu-node>.<tailnet>.ts.net` (via `tailscale serve`).
JSON, camelCase keys, ISO-8601 UTC timestamps, metric units. Every endpoint
except `/v1/health`, `POST /v1/auth/pair` and `POST /v1/auth/apple` requires `Authorization: Bearer <token>`.
Errors: `{ "error": { "code": "not_found", "message": "…" } }` with matching
HTTP status. `null` means "unknown / not recorded", never zero.

The Swift mirror of these shapes is `ios/Volta/Core/Models.swift`. Keep both in
sync; change additively.

With `VOLTA_VEHICLE_ID` set (one TeslaMate car id), `/v1/vehicles` lists only
that car and every route for another car's vehicle, drive or charge answers 404
`not_found`.

## Fleet Telemetry detail (operator opt-in)

`FLEET_TELEMETRY_ENABLED=true` adds `telemetry` to drive/charge detail; null means
no exact-bound recorded history in that session window. Disabled APIs omit it.

```text
FleetTelemetrySeries {source:"fleet_telemetry",samples:[FleetTelemetrySample],
                      gaps:[{start,end,reason}],coverage:FleetTelemetryCoverage,
                      downsampled:boolean,truncated:boolean}
FleetTelemetrySample {t,latitude,longitude,speedKph,powerKw,elevationM,batteryLevel,
                      energyRemainingKwh,batteryTempMinC,batteryTempMaxC,insideTempC,
                      outsideTempC,voltage,currentA,ratedRangeKm,routeBreakBefore,
                      longitudinalAccelerationMps2,lateralAccelerationMps2,invalidFields}
FleetTelemetryCoverage {sessionStart,sessionEnd,sampleStart,sampleEnd,
                        sourceSampleCount,returnedSampleCount,
                        metrics:{sampleField:FleetMetricCoverage}}
FleetMetricCoverage {start,end,sourceSampleCount,returnedSampleCount,
                     densityPerMinute,maxIntervalSeconds,returnedMaxIntervalSeconds,
                     gapCount,receiverGapCount,invalidGapCount,downsampled,truncated}
```

Measurements are nullable metric numbers with no carry-forward. Signal-only rows
need no GPS. `invalidFields` names Tesla fields explicitly invalid/malformed or
conflicting, distinct from absent observations; `Power` marks unusable electrical
power. Known gaps forbid interpolation. A receiver gap is real data loss: a
disconnected/silence span of at least 90s (shorter cadence rows are ignored,
seams <=1s coalesced); invalid gear/charge spans pass through. Drive
`interrupted`, route breaks (>120s or real loss) and energy nulling use only
real loss. Telemetry drives join across a stop <10 min that follows an observed
Park (the resume may start `gear`, `first_observed` or `speed`), or a <60s seam with
speed >5 km/h within 15s on both sides, never across real loss or invalid gear. At most 2,000 samples cover the complete
session: each metric's first, last, minimum and maximum valid observations are
retained. Explicit invalid observations and the neighboring metric observations
that delimit their unknown spans take priority. Time buckets retain one row per
metric with observations in that bucket, plus a generic row; unused slots receive
an additional even time selection. This preserves slow metrics whose fields
arrive separately from fast signals while respecting the total row bound. `downsampled`
distinguishes this bounded whole-session representation from source data. Coverage
counts, bounds, density and intervals are calculated from the complete source
series; `densityPerMinute` is a nullable number and is null when the session
duration is zero (undefined density). `maxIntervalSeconds` and
`returnedMaxIntervalSeconds` are null when fewer than two valid observations
exist; the latter describes the points actually returned.
`receiverGapCount` uses the complete receiver gap set, `invalidGapCount` counts
runs of explicit invalid observations, and `gapCount` is their sum. At most 2,000 gaps are returned; envelope
`truncated` means gaps were omitted, while a metric's `truncated` means an omitted
gap intersects that metric's coverage or its invalid break boundaries could not
fit in the sample budget. Clients must fail closed when required
coverage is downsampled or truncated beyond what their presentation can support.

Legacy path/samples remain unchanged. Clients treat the telemetry block as
optional: malformed or incompatible telemetry decodes as absent while valid
legacy drive/charge detail remains available. A Fleet Telemetry query failure also preserves
the legacy detail and returns `telemetry:null`; the server logs only a fixed error
code, without query text, values or database error data. Pack power requires operator sign calibration;
charge power is AC/DC input power. Invalid PackCurrent/PackVoltage makes drive power
unknown. Charge power prefers valid positive DC power, then valid positive AC
power; zero is reported only when both inputs are known zero. Invalid/null DC
paired with zero/unavailable AC stays unknown. An invalid unused input keeps its
raw field flag without erasing valid power; `Power` flags an unknown chosen power
when an electrical input is invalid.
Telemetry sample/path `elevationM` reuses only nearby private TeslaMate
SRTM observations (same drive, 60 seconds, 50 metres), otherwise null; drive
detail charts use the optional DEM described under drive rows. Module
temperature units are inferred and need live confirmation. See
[capture](TELEMETRY_CAPTURE.md) and [runbook](TELEMETRY_RUNBOOK.md).

## Health and auth

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/v1/health` | – | `{ ok, version, teslamate: { reachable, lastDataAt } }` |
| POST | `/v1/auth/pair` | `{ code, deviceName }` | `{ token, device: Device }` |
| POST | `/v1/auth/apple` | `{ identityToken, deviceName }` | `{ token, device: Device }` |
| GET | `/v1/auth/apple` | – | `{ available, linked }` |
| POST | `/v1/auth/apple/link` | `{ identityToken }` | 204 (enrolls that Apple Account) |
| GET | `/v1/me` | – | `Device` |
| DELETE | `/v1/me` | – | 204 (revokes this token) |

`Device`: `{ id, name, createdAt, lastSeenAt }`

### Sign in with Apple

`identityToken` is the identity token the app receives from Sign in with Apple.
The server checks Apple's signature, that the token was issued to the app named
by `APPLE_BUNDLE_ID`, and that it is at most ten minutes old. Each token is
accepted once. Sign-in returns the same device token as pairing, so everything
after sign-in is unchanged.

Volta is single-owner, so only an enrolled Apple Account gets a token. An Apple Account
is enrolled in one of two ways: a paired device posts its identity token to
`/v1/auth/apple/link`, or the operator runs `bun run cli apple-enroll`, which
lets the next Apple Account that signs in within ten minutes enroll itself.
`GET /v1/auth/apple` reports whether the server accepts Apple sign-in
(`available`) and whether any Apple Account is enrolled (`linked`).

| Status | Code | Meaning |
|---|---|---|
| 400 | `invalid_input` | Missing or malformed `identityToken` or `deviceName` |
| 400 | `invalid_apple_token` | Link only: the token failed verification or was already used |
| 401 | `invalid_apple_token` | Sign-in only: the token failed verification or was already used |
| 403 | `apple_id_not_enrolled` | The Apple Account is not enrolled and no enrollment is open |
| 429 | `rate_limited` | More than 30 sign-in or link attempts in ten minutes |
| 501 | `apple_sign_in_unavailable` | `APPLE_BUNDLE_ID` is not set |
| 503 | `apple_unreachable` | Apple's signing keys could not be fetched |

Link reports a bad token as 400 because a 401 on an authenticated route means
the device's own token was revoked.

## Vehicles

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `/v1/vehicles` | – | `[Vehicle]` |
| GET | `/v1/vehicles/{id}/status` | – | `VehicleStatus` |
| GET | `/v1/vehicles/{id}/summary` | `range=today\|7d\|30d,tz=UTC` | `ActivitySummary` |
| GET | `/v1/vehicles/{id}/timeline` | `hours=48` | `[TimelineSegment]` |
| GET | `/v1/vehicles/{id}/drives` | `from,to,limit(≤100),cursor` | `Page<DriveSummary>` |
| GET | `/v1/drives/{id}` | – | `DriveDetail` |
| GET | `/v1/vehicles/{id}/charges` | `from,to,limit,cursor` | `Page<ChargeSummary>` |
| GET | `/v1/charges/{id}` | – | `ChargeDetail` |
| GET | `/v1/vehicles/{id}/idles` | `from,to,limit,cursor,minMinutes=10` | `Page<IdleSummary>` |
| GET | `/v1/vehicles/{id}/battery` | – | `BatteryHealth` |
| GET | `/v1/vehicles/{id}/mileage` | `bucket=day\|week\|month` | `[MileageBucket]` |
| GET | `/v1/vehicles/{id}/records` | `tz=UTC` | `Records` (see [Personal records](#personal-records)) |
| GET | `/v1/vehicles/{id}/speed-efficiency` | `from,to` | `SpeedEfficiency` (see [Efficiency by speed](#efficiency-by-speed)) |
| GET | `/v1/vehicles/{id}/firmware` | – | `[FirmwareUpdate]` |
| GET | `/v1/vehicles/{id}/places` | – | `[Place]` (TeslaMate geofences) |
| GET | `/v1/vehicles/{id}/tires` | `from,to,tz=UTC` | `TireHistory` (see [Tyre pressure history](#tyre-pressure-history)) |
| GET | `/v1/vehicles/{id}/commands` | – | `CommandCapability` |
| POST | `/v1/vehicles/{id}/commands/{name}` | command-specific object | `CommandReceipt` |

`Page<T>`: `{ items: [T], nextCursor: string|null }`. Lists are newest first.

### Vehicle commands

Both command routes require normal paired-device authentication and a valid
TeslaMate vehicle ID. `CommandCapability` is
`{available:boolean,reason:string|null,commands:string[]}`. `available` is true
only when the private commander reports a live, configured, authorized backend
with command scopes; it is readiness, not proof that a vehicle will execute a
future command. Unavailable reasons are `commands_unavailable`,
`authorization_required`, `reauthorization_required`,
`command_scope_required`, `vehicle_not_found`, or `stub_mode`, and `commands`
is then empty. A missing, unreachable, old, malformed, or stub commander fails
closed. Clients enable a control only when the capability is available and its
name is present in `commands`.

POST repeats the capability check immediately before relay and refuses the
stable unavailable reason or a command missing from the fresh list. This keeps
a cached live capability from turning commander's synthetic stub success into
an apparent vehicle success. The preflight itself makes no Tesla call.

Every POST requires `Content-Type: application/json` and an `Idempotency-Key`
of 16–128 characters from `[A-Za-z0-9_-]`. The client creates and persists one
key per confirmed user intent and reuses that same key and body across retries;
it must never create a new key merely because a response was lost. Unresolved
intents may be replayed only while they are less than 24 hours old, matching the
commander receipt lifetime; after that they expire without an automatic resend.
Bodies are flat objects, at most 4096 bytes, with no duplicate, unknown, extra,
null, or coerced fields:

| Name | Body |
|---|---|
| `lock`, `unlock`, `climate_on`, `climate_off` | `{}` |
| `charge_start`, `charge_stop`, `open_charge_port`, `close_charge_port` | `{}` |
| `honk`, `flash`, `sentry_on`, `sentry_off`, `wake_up` | `{}` |
| `set_temps` | `{driverTempC,passengerTempC}`; numbers 15–28 |
| `set_charge_limit` | `{percent}`; integer 50–100 |
| `actuate_trunk` | `{whichTrunk:"front"|"rear"}` |
| `window_control` | `{command:"vent"|"close"}` |
| `trigger_homelink` | `{latitude,longitude}`; numbers −90…90 and −180…180 |
| `seat_heater` | `{heater,level}`; integers 0–5 and 0–3 |
| `steering_wheel_heat`, `defrost` | `{on:boolean}` |

Seat-heater indices follow Tesla's proxy contract: front left `0`, front right
`1`, second-row left `2`, second-row left back `3`, second-row center `4`, and
second-row right `5`. They are not UI seat ordinals. `locate` is intentionally
not in the relay allowlist or capability list: Locate sound isn’t supported by
Tesla’s command service. It must not be approximated with the horn.

Success is `CommandReceipt`: `{ok:true,command,requestId}`. The relay preserves
commander's HTTP status, safe `error.code`, optional `command`/`requestId`,
`Retry-After`, and `Idempotency-Replayed: true`, while replacing upstream text
with fixed safe messages. A timeout, lost response, or malformed response after
sending is `command_outcome_unknown`; the command may have run. Inspect status
and replay only the same intent key instead of blindly submitting a new UUID.
`503 command_not_sent` means the deadline elapsed before sending.
`503 command_budget_unavailable` means accounting failed before the command was
sent. `429 command_budget_exhausted` means the existing monthly Fleet API lane
or combined cap is spent. Neither outcome permits an automatic new-key retry.

`GET /v1/tesla/status` also returns the additive booleans `commandsEnabled` and
`commandScopeRequired`. Older or malformed commander responses safely decode as
false. A connected read-only account may have `commandScopeRequired: true`;
starting the explicit control-enablement sign-in upgrades consent without first
disconnecting that account, and cancelling that sign-in preserves the existing
read-only connection. Consent upgrades must use the same Tesla account and retain
the existing charging-history namespace.

### Shapes

```
Vehicle        { id, name, model, trim, exteriorColor, vinSuffix, firmware, hasData }
VehicleStatus  { vehicleId, state: online|asleep|offline|driving|charging|updating,
                 updatedAt, batteryLevel, usableBatteryLevel, ratedRangeKm, estRangeKm,
                 chargeLimit, chargingState: disconnected|stopped|charging|complete|null,
                 chargerPowerKw, minutesToFull, insideTempC, outsideTempC, climateOn,
                 driverTempSettingC, locked, sentryMode, odometerKm,
                 location: Location|null, locationUpdatedAt, firmware,
                 packTempMaxC, packTempMinC, energyRemainingKwh, chargePortDoorOpen,
                 chargePortLatch, tpms: { fl, fr, rl, rr }, telemetryFreshness,
                 chargeEnergyAddedKwh, chargerVoltage, chargerCurrentA, fastCharger,
                 chargeCableType, chargeStartedAt, chargeStartObserved, activeChargeId,
                 chargeReadyAt, liveDrive?: LiveDrive }
TireReading    { pressureBar: number|null, updatedAt: timestamp|null }
LiveDrive      { gear: LiveReading<P|R|N|D>|null, speedKph: LiveReading<number>|null,
                 powerKw: LiveReading<number>|null, quiet: LiveQuiet|null }
LiveReading    { value, observedAt, current: boolean, source: fleet_telemetry|teslamate }
LiveQuiet      { since, speedBelowKph }
```

`liveDrive` is what the car is doing on the road; it is omitted when nothing is
known (a parked car without telemetry). Each reading carries when it was
observed and whether it holds now (`current`); a reading that is not current
is the last one seen, not a live value. Gear comes from Fleet Telemetry's
change-only `Gear` (Invalid, SNA and Unknown are null) and is current while the
stream is connected. Speed and power come from the stream or from the open
TeslaMate drive's newest position (`source`). The stream sends them with
`Location`, only after the car has moved (normal profile: at most every 2 s,
after 3 m; economy profile: every 10 s, after 15 m). On a connected stream
they are current for one installed interval plus 2 s of transit, but at least
10 s (so 10 s on the 2 s profile and 12 s on economy). The interval is the
configured one (2 or 10 s) that the shortest gap between consecutive recent
fixes at 20 km/h or more allows. Slower fixes can be far apart on either
profile, so without a fast pair the interval is unknown and the window is
10 s. The stillness window below is five times the interval, within 10 to
60 s; a TeslaMate
position is current for 30 s, and only when it is newer than the stream's
last position report. Per value a current reading beats a stale one, then
the newer one wins. `powerKw` is battery power: positive
drives, negative is regen. Stream power uses `PackVoltage` and `PackCurrent`
from the same payload with the operator's recorded `PackCurrent` sign, and is
null without that calibration. `quiet` is set when a connected stream in R,
N or D with a valid GPS fix has sent no position for longer than the stillness window,
counted only up to the time the pipeline is proven to have stored everything
the car sent: the receiver seen alive and the consumer caught up (stream
health, written every 15 s), less 2 s for transit, and only while that proof
is under 45 s old. Silence after a receiver or consumer failure proves
nothing, so its readings just go stale. It is not a claim that the car stopped: a car moving slower than the report
distance per interval (1.5 m/s in both profiles) can stay silent. It says
the car has reported no movement since `since`, and its average speed since
then is below `speedBelowKph` (that distance over the proven quiet time less
one interval). The app shows the bound ("Under 2 mph"), and "Stopped" once
the bound is under 0.5 km/h, where any allowed speed reads 0. The receiver holds the last speed a stopping car reported, usually
1 to 5 mph, so that reading is never current here. `quiet` is null when a
current speed observed after the stream's last report exists, and never inferred without a fix or a known
cadence. Gear and readings
outlast the drive: clients decide what to show from gear and `state`.

Live charging comes from Fleet Telemetry's `DetailedChargeState` while the
stream is connected, or when that state is newer than every TeslaMate
observation; otherwise from TeslaMate's open charging process. `minutesToFull`,
`chargeReadyAt`, `chargerVoltage` and `chargerCurrentA` are set only while
charging. `chargeReadyAt` is the car's estimate counted from when it was made,
and `minutesToFull` is what remains of it now; both are null once it has passed.
A session is DC (`fastCharger`, DC power and counter) once it has drawn DC power,
which holds after its power falls to zero; otherwise the newer positive AC or DC
power, or a `FastChargerPresent` reported during the session, decides.
`chargeEnergyAddedKwh` is the session's own counter (AC or DC), null when it
predates the session. A charging state belongs to the open telemetry session;
Complete or Stopped keeps the newest one. `chargeCableType` is Tesla's raw value
(`CableTypeSAE`, `CableTypeIEC`, `CableTypeGB_AC`, ...). `activeChargeId` is that
telemetry session's negative charge id, else the open TeslaMate process; use
it with `GET /v1/charges/{id}` for the session curve. `chargeStartObserved` is
false when telemetry didn't see that session's charge start: it resumed after a
gap long enough to split the session, or joined a charge already under way. The
session may continue an earlier charge or be a new one that began while
telemetry was away; only other evidence, such as the energy counter, tells
which. Null without a telemetry session. `location.address` names the
newest TeslaMate charge or drive end within 50 m of the car; nothing is geocoded.

```
TelemetryFreshness { connected: boolean, lastSeenAt: timestamp|null,
                     recordedAt: { telemetryField: timestamp } }
Location       { latitude, longitude, heading, address, placeName }
ActivitySummary{ range, distanceKm, driveCount, chargeCount, energyUsedKwh,
                 efficiencyWhPerKm, energyAddedKwh, chargeCost, currency,
                 periodStart, periodEnd, timeZone }
TimelineSegment{ kind: drive|charge|idle|asleep|offline, start, end }
DriveSummary   { id, start, end, startAddress, endAddress, distanceKm, durationMin,
                 startBatteryLevel, endBatteryLevel, energyUsedKwh, efficiencyWhPerKm,
                 maxSpeedKph, avgSpeedKph, outsideTempAvgC, regenKwh?, drivingMin? }
DriveDetail    DriveSummary + { path: [DrivePoint], elevationGainM, elevationLossM?,
                 elevationMinM?, elevationMaxM?, charts?: DriveCharts | null }
DriveCharts    { start, end, series: { energyRemainingKwh?, batteryLevel?,
                 batteryTempMinC?, batteryTempMaxC?, insideTempC?, outsideTempC?,
                 ratedRangeKm?, speedKph?, elevationM?, powerKw?: [ChartPoint] } }
ChartPoint     { t, v }
DrivePoint     { t, latitude, longitude, speedKph, powerKw, elevationM, batteryLevel }
ChargeSummary  { id, start, end, address, placeName, energyAddedKwh, energyUsedKwh,
                 startBatteryLevel, endBatteryLevel, durationMin, maxPowerKw,
                 fastCharger, cost, currency, outsideTempAvgC,
                 latitude?, longitude?, source?, avgPowerKw?, city?, street?,
                 energyFromGridKwh?, fastChargerBrand? }
ChargeDetail   ChargeSummary + { samples: [ChargeSample], efficiency }
ChargeSample   { t, batteryLevel, powerKw, voltage, currentA, ratedRangeKm }
IdleSummary    { id, start, end, address, placeName, durationMin, startBatteryLevel,
                 endBatteryLevel, rangeLostKm, energyLostKwh, sentryMinutes,
                 climateMinutes, asleepMinutes, latitude?, longitude? }
BatteryHealth  { capacityNewKwh, capacityNowKwh, healthPercent, ratedRangeAt100Km,
                 history: [{ date, ratedRangeAt100Km, capacityKwh }],
                 avgIdleDrainPctPerDay }
MileageBucket  { start, distanceKm, driveCount, energyUsedKwh }
FirmwareUpdate { version, installedAt, previousVersion }
Place          { id, name, latitude, longitude, radiusM, costPerKwh }
```

Telemetry drive rows (`source:"fleet_telemetry"`, list and detail) follow these
rules. A joined trip spans its first start to its last end, stop included:
`durationMin` and `avgSpeedKph` (= distance / full duration) include the stop;
energy, battery levels, score and efficiency are computed across the whole
window, falling back to the sum of each joined session's measurement when the
whole window cannot be measured. `distanceKm` = end odometer minus the latest
odometer reading at or before the start (change-only: no earlier than 30 min
before the start or the previous trip's start, never across real loss), else
the first reading inside the trip; when the trip (or a joined session) ended in
an observed Park, the end may use a delayed report up to 120s after the end
(before the next trip or session, never across real loss); an open or
gap-ended trip never borrows a later reading. GPS distance remains the fallback; it sums only consecutive positions at most
120s apart that one joined session contains entirely (touching sessions share
their boundary instant), so it never bridges a parked stop (however short) or
other position gap; with no such pair it is unknown, never 0 km. A joined trip whose positions have a gap
at the stop is measured per session, each with its own coverage rules, in list,
detail, summary and mileage alike. List,
summary and mileage use the same distance and energy rules (energy: whole-window
EnergyRemaining, then whole-window pack power, then the sum over joined sessions). `route` is a preview simplified with
Ramer–Douglas–Peucker (5 m tolerance, at most 300 points; the tolerance doubles
over the cap, and even thinning is the last resort); each continuous run is
simplified separately, endpoints are kept and the first point after a break
keeps `routeBreakBefore`, so a parked stop without positions is a break.
`startCity`/`endCity` fall back to the city of the nearest local TeslaMate
address within 3 km when no geofence or address within 150 m matches (the
address stays null). An endpoint with no such match, parked at a telemetry DC
fast charge (a charge session ending within 15 minutes before the start or
beginning within 15 minutes after the end, no drive between, reporting DC
charging power), reads `"DC fast charger"` (`"Supercharger"`
when TeslaMate logged a Tesla charger during it) as its address, and
as its city when no city is within 3 km; telemetry streams no charger site
name. `regenKwh` (number|null, positive kWh) integrates the
negative part of calibrated pack power (positive = discharge) between
consecutive samples at most 30s apart, clipped to the joined sessions (a parked
stop, where the car may even charge, never counts; clipped edges are linearly
interpolated); it is null unless those intervals cover
>=80% of the trip's moving time, with no real loss or invalid pack
voltage/current. TeslaMate rows omit `regenKwh`; clients treat a missing key as unknown.
`drivingMin` (telemetry rows) is the time inside the joined drive sessions,
i.e. `durationMin` minus joined parked stops.

Drive detail adds `charts`, `elevationGainM` and `elevationLossM` (detail only,
never in lists). TeslaMate drives return `charts:null`, `elevationGainM` from
`drives.ascent` and `elevationLossM` from `drives.descent` (null when absent).
For telemetry drives `charts` covers exactly the drive's (joined) window,
`start`..`end` equal to the detail's (an open drive's window may advance while
the detail is built; the charts still cover the detail's own span), and each series is a forward-filled step
line for the client to draw without breaks:
- the first point is at `start` holding the last value observed at or before
  it, looked up to 12 h back (change-only signals such as temperatures or
  range may hold for hours; a newer value always supersedes an older one, so
  bounding the lookup by the previous drive would only lose seeds). A seed is
  discarded when that observation was reported invalid or a real data loss
  separates it from the start (the car resends every field when the stream
  resumes). Without a seed the series starts at the first observation inside
  the drive;
- one point per change (values are rounded first: kWh to 0.01, everything else
  to 0.1), then a final point at `end` holding the last value;
- gaps, data loss and parked stops never break or end a series; observations
  reported invalid are skipped (the step holds), and `powerKw` is unknown
  while PackVoltage/PackCurrent is invalid;
- a metric with no values is omitted entirely; `series` may be `{}`;
- `speedKph`, `powerKw` and `elevationM` are bounded to 600 points: first and
  last points plus the minimum and maximum of each of 299 equal-time buckets.
`ratedRangeKm` is Fleet Telemetry `RatedRange` (miles x 1.609344), the only
range field exposed to the API's read-only views (EstBatteryRange and
IdealBatteryRange are recorded by the normal profile but not exposed; the
economy profile records no range). `batteryLevel` is `BatteryLevel`;
`batteryTempMinC`/`MaxC` are `ModuleTempMin`/`ModuleTempMax`; `powerKw` is
calibrated pack power (positive = discharge).

Fleet Telemetry has no elevation field, and TeslaMate `positions.elevation`
is too sparse to reuse for a profile (positions arrive minutes apart when
TeslaMate is not streaming). Telemetry elevation therefore
comes from an optional offline DEM: set `ELEVATION_DEM_DIR` to a directory of
SRTM/Skadi `.hgt` tiles (`N37/N37W123.hgt` or flat `N37W123.hgt`, `.hgt.gz`
accepted; 1201x1201 or 3601x3601 big-endian int16, -32768 = void, bilinear
interpolation, void posts dropped). The path is sampled every 50 m within
continuous runs (never across a route break; a position jump implying more than
70 m/s is treated as a break; longitude interpolation takes the short way across
the antimeridian) to fill `series.elevationM`; a drive that would need more than
100000 samples (counted exactly, before sampling) gets no `elevationM` and null gain/loss;
`elevationGainM`/`elevationLossM` come from a 5-point median followed by 2 m
hysteresis (the final residual is settled), computed separately for each
continuous run (split at route breaks and terrain voids, so a level change
across a break or void is never counted) and summed, rounded to 0.1 m, and are null unless at least 80% of samples have terrain
data. `elevationMinM`/`elevationMaxM` are the extrema of the full DEM profile,
before chart thinning, or null without terrain data. Without `ELEVATION_DEM_DIR` (or tiles) they are null and `elevationM`
is omitted. The API never downloads tiles. `server/scripts/fetch-elevation-tiles.sh
<dir> --tiles-file <private-manifest>` fetches named public Skadi tiles from
the AWS Open Data `elevation-tiles-prod` bucket. Select tile names on the private
database host, keep the manifest outside git, and send only tile names upstream.
The legacy four bounding-box arguments remain supported; conversion to tile names
is local. There is no default region, and each run accepts at most 400 unique tiles.

With Fleet Telemetry enabled and bound, charge lists merge derived telemetry
charge sessions (`source:"fleet_telemetry"`, negative `id`, accepted by
`/v1/charges/{id}` and cursors) with TeslaMate processes (`source:"teslamate"`).
Telemetry windows and TeslaMate processes linked by overlap resolve as one
group. Telemetry replaces the group's TeslaMate processes only when every
member was read (a failed query keeps the group on TeslaMate), no process is
still open, every measured telemetry charge has a measurable `energyAddedKwh`,
a stop with positive evidence (explicit zero power, a charge-state close or the
next drive; an open or gap-split session without one is unsettled) and no lost
data (gap >=90s), and no lost data or uncovered seam >=90s between fragments
falls inside any process's covered span (earliest overlapping window start to
latest end); otherwise TeslaMate stays and the overlapping partial telemetry is
dropped from lists and totals. An open TeslaMate process groups only up to its
last recorded sample and is never hidden. TeslaMate also remains where
telemetry has no coverage or no reported charge power. Telemetry `start`/`end`
are trimmed to reported AC/DC power >0 and never reach the next drive; the end
is the charging source's first explicit non-positive power, never an invalid or
missing reading (that leaves the stop uncertain). Order, `from/to` and cursors
use the untrimmed session start. Battery levels are rounded BatteryLevel at the
edges; `energyAddedKwh` is the EnergyRemaining delta, else held-power
integration (null across lost data or unknown power). Edge values hold
change-only readings but never across an invalid observation or lost data.
`maxPowerKw` and energy-weighted `avgPowerKw` use the charge power rule below.
`address/placeName/city/street` come from TeslaMate's nearest address (<=150m)
and containing geofence, never an external geocoder. Each replaced TeslaMate
receipt counts once: `cost` sums the receipts assigned to that charge (largest
overlap, then more energy, then earlier), null when it has none or any is
unpriced; summary `chargeCost` counts a charge whose overlapping receipts are
all priced but carried by a sibling. `energyUsedKwh`, `efficiency` and
`energyFromGridKwh` are null (no measured grid energy is exposed). Detail
`samples` hold at most 2,000 thinned points.
Summary charge totals use the merged list; charger locations and timeline remain
TeslaMate-only. `street` is house number plus road, else null.

`ChargeSummary.latitude/longitude` and `IdleSummary.latitude/longitude` are
additive optional fields, returned as numbers or null. Charge list/detail use
the charging process's linked TeslaMate position, falling back to the recorded
address coordinates. Idle list uses the preceding activity's end position (the
drive endpoint or charge position); when absent, it uses the nearest position
for that vehicle within 15 minutes of idle start, with ties resolved by earlier
timestamp then position ID. No observation in that window means null. These
lookups use recorded data and do not call a geocoder. Clients must accept the
fields being absent or null and must not geocode addresses as a substitute; without coordinates a
session is mapped only via a matching `Place` (geofence) name.

`ActivitySummary.energyUsedKwh` is null when any included drive lacks
measured energy; `efficiencyWhPerKm` instead uses the drives that measured
energy (their energy over their own distance) and is null only when none did.

`/summary` accepts optional `tz`, an IANA zone name validated with `Intl`
(for example `America/New_York`); omitted means `UTC`. Invalid or empty names
and numeric offsets return 400 `invalid_input` in the standard error envelope.
`today` starts at midnight in that zone. `7d` and `30d` retain their rolling-window
meaning: the same local wall time seven or thirty calendar days earlier, rather
than the start of a calendar week/month. DST can change the elapsed hours in a
window. The additive `periodStart` and `periodEnd` fields are ISO-8601 UTC bounds;
`timeZone` is the resolved zone name. Totals include sessions whose start is
`>= periodStart` and `< periodEnd` (the single request instant), without prorating
sessions spanning a boundary. The default UTC calculation remains unchanged.

Idles are derived: gaps between consecutive drives/charges longer than
`minMinutes`, using TeslaMate `positions`/`states` for battery and state.
Health is derived from TeslaMate's rated range at 100% trend (same approach as
TeslaMate's "Battery Health" Grafana dashboard).

## Tesla-billed charging (preview, off by default)

Sessions Tesla billed to the linked account, stored by the operator CLI or the
optional daily import; see
[Tesla-billed charging history](CHARGING_HISTORY.md). Separate from TeslaMate
`charges` and never merged with them. Reads never call Tesla.

| Method | Path | Query | Response |
|---|---|---|---|
| GET | `/v1/tesla/charging-history` | – | `BilledChargingStatus` |
| GET | `/v1/vehicles/{id}/tesla-charging-sessions` | `limit(≤50, default 25),cursor` | `Page<BilledChargingSession>` |

```
BilledChargingStatus  { available, enabled, connected, sessions, unmatched,
                        lastSync: { finishedAt, windowStart, windowEnd,
                                    windowComplete, outcome } | null }
BilledChargingSession { id, source: "tesla_billed", site, countryCode, startedAt,
                        endedAt, unlatchedAt, billingType, billedEnergyKwh,
                        currency, totalDue, netDue, fees: [BilledFee], invoiceCount }
BilledFee             { type, currency, pricingType, unit, isPaid, status,
                        totalDue, netDue }
```

`id` is Tesla's session ID as a string. Every other field may be null.
`billedEnergyKwh` is the kWh Tesla billed, not energy added to the battery.
`totalDue`/`netDue` are null unless every fee shares one currency and carries
the amount; a null `currency` means unknown. `sessions` counts the current
link's stored rows and `unmatched` those with no exact-VIN TeslaMate car; they
are not listed under any vehicle. `windowComplete` refers only to that sync's
window, never the whole account history, and is true only with `outcome:
"total_reached"`; any other outcome (for example `total_conflict` or
`page_limit`) leaves coverage of the window unknown. `lastSync` is the latest
run; its `outcome` is `in_progress` while that run is running or if it
stopped before recording why, and `finishedAt` is then its latest checkpoint. No VINs, invoice IDs or file names are
returned. Rows from an earlier or replaced Tesla link are hidden.

Errors: 501 `tesla_link_unavailable` (sign-in not set up), 503
`tesla_unavailable` (commander unreachable), 409 `tesla_not_connected` (list
only; the status reports `connected: false`), 409 `tesla_link_changed` (the
Tesla link was disconnected or replaced while the read was in flight, or the
`cursor` was issued under an earlier link; nothing from the earlier link is
returned, restart from the first page without a cursor), 404 `not_found`
(vehicle), 400 `invalid_input` (limit or cursor, including a cursor for another
vehicle or an older unbound cursor format). A car without a valid VIN returns an
empty page.

`nextCursor` is opaque. It is bound to the vehicle and to the Tesla link that
issued it, through a one-way digest that reveals no account, namespace or VIN.
After a disconnect the list answers `409 tesla_not_connected`; after a relink an
old cursor answers `409 tesla_link_changed` instead of continuing in the new
account's rows.

## Recording availability (v1 implementation notes)

TeslaMate populates drive endpoint IDs and distance when a drive closes. Open
drives derive distance from their first/latest recorded odometer positions. A
drive without any measurable distance is omitted from history pages and
summary/mileage calculations until observations arrive; requesting its detail
returns 409 `data_unavailable`. Existing JSON shapes remain unchanged. A vehicle
without a recorded SOC observation also returns 409 for status. `Vehicle.hasData`
is evaluated over the same rows status reads (the latest position from the last 24
hours or within 15 minutes of the latest full poll, and the newest sample of an
open charging session), plus exact-bound Fleet Telemetry BatteryLevel when enabled: it is false exactly when status for that vehicle would
return 409 at that moment. Clients prefer a vehicle with data as the default
selection. True only means status has a battery reading, not that recording is
recent or densely sampled. Servers predating the field omit it
(treat as unknown).

Idle asleep minutes require logger-state coverage of the entire gap (known awake
coverage returns zero). Climate minutes are an estimate from recorded booleans
carried forward at most five minutes per sample: recorded off time can yield an
estimated zero; no recorded climate boolean yields null. Stale, unfinished
activity rows have unknown end times and extend to now in status/timeline/idle
derivation; confirm TeslaMate collection before treating these as complete
history.

Live Fleet Telemetry additions are gated by `FLEET_TELEMETRY_ENABLED=true` and an exact VIN-digest binding. TPMS corners contain `TireReading`; temperatures are Celsius, odometer and ranges kilometres, energy kWh, pressures bar. `SentryModeStateOff` is false, known active sentry states are true, unknown/invalid is null. `climateOn` and `driverTempSettingC` come from `HvacPower` and `HvacLeftTemperatureRequest` (Celsius only) when live: `HvacPowerStateOff` is false; On and Precondition are true; cabin overheat protection (its own mode and limit) and unknown/invalid keep TeslaMate's recorded value. `chargePortLatch` preserves the upstream enum name. A change-only field can remain current for hours: freshness comes from connectivity and receiver/consumer health, not per-field expiry. Disconnected streams retain observations and their timestamps. New clients accept older responses without these optional fields.

## Service log and recorded charging locations (placeholder-screens branch)

All routes require device pairing and validate the TeslaMate vehicle ID. Volta
is single-owner: service records belong to the vehicle, shared across paired
phones, not to a phone installation. The API writes only its own `volta` schema.

- `GET /v1/vehicles/{id}/service`: `{odometerKm, recordedAt, source, items, events}`.
  Items have `id`, `name`, nullable `intervalKm/intervalMonths`, `nextDate`,
  `nextOdometerKm`, `remainingKm`, `remainingDays`, `progress` (0–1 or null).
  Events have `id`, `itemId`, `completedAt`, nullable `odometerKm`.
- `POST /v1/vehicles/{id}/service`: `{name, intervalKm?, intervalMonths?}` → 201
  item. At least one positive interval required; name ≤100 characters,
  distance ≤1,000,000 km, whole months 1–1,200.
- `POST /v1/vehicles/{id}/service/{item}/events`: `{completedAt, odometerKm?}`
  → 201 event. UTC timestamp must be valid, with a nonfuture UTC calendar date and year ≥1970. The UI submits the start of the chosen local day. Odometer
  0–10,000,000 km or null. Backdated events remain in history; only the latest
  dated event (latest recorded/edited when dates tie) anchors due calculations. Calendar months clamp month-end dates.
  A current odometer below the completion reading makes distance due unknown.
- `GET /v1/vehicles/{id}/charger-locations`: array of `{id, name, latitude,
  longitude, sessionCount, lastVisit, energyAddedKwh, avgPowerKw,
  powerSessionCount, cost, currency}`. IDs are `g:<geofence>`, `a:<address>` or
  `s:<session>` when no named location exists. Unknown coordinates stay null.
  Total energy/cost requires every session to have that field. Average power is
  mean recorded energy-used / duration-hours, not sample peak or rated power.
- `GET /v1/vehicles/{id}/charger-locations/{location}/sessions`: normal
  `Page<ChargeSummary>`, supporting limit/from/to/cursor; cursor scope binds
  vehicle, location and filters. No geocoding/search/directions/Tesla calls.

Before rolling out, an administrator applies `service-schema.sql` then
`auth-grants.sql` in the database (bootstrap/auth recovery include both).
Fleet odometer is optional behind FLEET_TELEMETRY_ENABLED and requires
`deploy/telemetry/sql/003_service_odometer.sql` after migrations 001/002.
A verified vehicle binding and a newer valid nonconflicting observation are
required; otherwise the API uses the latest TeslaMate position/drive end reading.
No deployment has been performed for this branch.

Service corrections: `PATCH /v1/vehicles/{id}/service/{item}` takes the same
name/interval body as creation; `DELETE` on that path removes the item and all
its events atomically. `PATCH /v1/vehicles/{id}/service-events/{event}` takes the
completion body; `DELETE` removes that completion and recalculates due from the
remaining history. Every mutation scopes the item/event to its vehicle. iOS
exposes these via row menus and asks before deleting history.

## Personal records

`GET /v1/vehicles/{id}/records` requires device pairing and validates the
TeslaMate vehicle ID (another or unscoped car is 404). It is read-only, writes
nothing and calls no Tesla or third-party service. Query: optional `tz` (IANA
zone, default `UTC`; a bad zone is 400), used only to assign drives to calendar
days.

Records are Volta-defined bests over every finished drive and charging session
in the history the lists show: the merged Fleet Telemetry view when that is
enabled and has sessions, otherwise TeslaMate. Each record names the drive or
session that holds it, so a client can open it with `/v1/drives/{id}` or
`/v1/charges/{id}`.

```json
{
  "vehicleId": 1, "timeZone": "America/Los_Angeles",
  "driveCount": 812, "chargeCount": 340, "firstDriveAt": "2025-02-01T16:04:00.000Z",
  "drives": {
    "longestKm":            { "id": 412, "start": "…", "value": 431.2 },
    "longestMin":           { "id": 412, "start": "…", "value": 288 },
    "mostEfficientWhPerKm": { "id": 77,  "start": "…", "value": 118.4 },
    "efficiencyDrives": 640
  },
  "days": {
    "mostDistanceKm": { "day": "2026-07-04", "value": 502.7, "driveCount": 5 },
    "longestStreak":  { "days": 23, "firstDay": "2026-05-02", "lastDay": "2026-05-24" }
  },
  "charges": {
    "mostEnergyKwh":  { "id": 205, "start": "…", "value": 61.3 },
    "highestPowerKw": { "id": 233, "start": "…", "value": 250 }
  }
}
```

- Only finished drives and sessions count; an open one is still growing. A
  TeslaMate row is open while `end` is null, a Fleet Telemetry session while
  ingestion still reports it running (its `end` is then only its latest
  observation). `driveCount` and `chargeCount` count the finished rows.
- Drive energy and efficiency follow the drive list, including its Fleet
  Telemetry energy fallback for TeslaMate drives without rated-range energy.
  If that fallback lookup fails, those drives stay unmeasured and the other
  records are still returned.
- A value that is missing, not a number, zero or negative is skipped, never read
  as zero. A record with no qualifying row is `null`, and so is every record for
  a car with no history.
- `mostEfficientWhPerKm` is the lowest Wh/km over drives of at least 10 km with
  measured energy; `efficiencyDrives` says how many drives qualified. Shorter
  hops can read implausibly low.
- `days` uses the local calendar day in `tz` on which each drive started, even
  when it ends after midnight. `mostDistanceKm` rounds each drive's distance
  to the millimetre and sums those, so days whose totals are equal at that
  precision tie.
  `longestStreak` is the longest run of consecutive local days with at least one
  drive.
- `highestPowerKw` is the session's highest recorded charger power, as
  `ChargeSummary.maxPowerKw`.
- Ties go to the earliest drive, session, day or run: the first to set a mark
  keeps it.

## Efficiency by speed

`GET /v1/vehicles/{id}/speed-efficiency` is **off by default**: unless the
server runs with `SPEED_EFFICIENCY_ENABLED=true`, a valid request for a known
car answers `501 speed_efficiency_unavailable`. It requires device pairing and
validates the TeslaMate vehicle ID (another or unscoped car is 404). It runs one
read-only SELECT over TeslaMate `positions.speed` and `positions.power` for
the car's drives; it writes nothing and calls no Tesla or third-party service.
That SELECT reads and sorts every drive sample in the window, so the server
runs one at a time: a request made while one is running gets
`429 busy` and may retry shortly.

Query: optional `from` and `to` (ISO 8601 UTC instants with up to six
fractional digits, `from` inclusive, `to` exclusive). `to` defaults to now and
`from` to 365 days before `to`; `from` must precede `to` or, without one, now,
and both must be in year 0001 or later. The whole window is checked first,
whether or not the endpoint is enabled: any bad value is 400, then an unknown
car is 404, then a disabled server is 501. The response
repeats the effective bounds exactly, to the microsecond.

```json
{
  "vehicleId": 1, "source": "teslamate",
  "from": "2025-11-30T20:00:00.000000Z", "to": "2026-11-30T20:00:00.000000Z",
  "bandKph": 10, "minSpeedKph": 10, "maxGapSeconds": 120, "minBandKm": 1,
  "bands": [
    { "minKph": 60, "maxKph": 70, "distanceKm": 812.4, "energyKwh": 121.9,
      "whPerKm": 150.05, "minutes": 749.9, "intervals": 9120, "drives": 214 },
    { "minKph": 160, "maxKph": null, "distanceKm": 0.4, "energyKwh": 0.12,
      "whPerKm": null, "minutes": 0.15, "intervals": 2, "drives": 1 }
  ],
  "coverage": { "drives": 214, "distanceKm": 812.8, "minutes": 750.05,
    "intervals": 9122, "belowMinSpeedKm": 12.3, "whPerKm": 150.12 }
}
```

- Rows of one drive that share a timestamp are one sample: equal values
  collapse, and a value that disagrees between them is treated as not
  recorded, so the result never depends on row order.
- Each pair of consecutive samples of one drive is an interval. Its speed and
  power are the means of its two ends; its distance is that speed times its
  duration and its energy that power times its duration, so a band's
  `whPerKm` is energy over distance, weighted by distance.
- An interval counts only when both ends recorded speed and power and it lasts
  more than 0 and at most `maxGapSeconds`. Longer intervals are recording gaps
  and a sample missing either value breaks the intervals on both sides; nothing
  is bridged or interpolated. Speeds outside 0–300 km/h and power beyond
  ±1000 kW are treated as faults and break their intervals the same way.
- `energyKwh` is an estimate integrated from the `power` TeslaMate records for
  the car (negative while regenerating), not a metered figure. Which loads
  that reading includes is up to the vehicle; it is not a drivetrain model,
  and a band mixes whatever weather, elevation and load it was driven in.
- Bands are `bandKph` wide from `minSpeedKph`; the band from 160 km/h is open
  (`maxKph: null`). Intervals slower than `minSpeedKph` (stop-and-go, parking)
  are not banded; their distance is `coverage.belowMinSpeedKm`.
- A band with no counted interval is absent, never zero. A band or the total
  with less than `minBandKm` of distance states `whPerKm: null` while still
  reporting its sums. The comparison allows one micrometre (1e-9 km) of
  floating-point rounding, so a summed 0.999999999… km counts as 1 km. `coverage` totals the banded intervals; `drives` counts
  distinct drives, not a sum of the bands.
- Samples are assigned to the window by their own timestamps, so a drive that
  crosses `from` or `to` contributes only its intervals inside the window.
- `source` is `teslamate`: Fleet Telemetry sessions are not read here.

## Tyre pressure history

`GET /v1/vehicles/{id}/tires` requires device pairing and validates the
TeslaMate vehicle ID (another or unscoped car is 404). It runs one read-only
SELECT over TeslaMate `positions.tpms_pressure_fl/fr/rl/rr`; it writes nothing
and calls no Tesla or third-party service.

Query: optional `from` and `to` (ISO 8601 instants, `from` inclusive, `to`
exclusive; `to` defaults to now, so readings stamped in the future are left
out, and `from` must precede `to` or, without one, now) and `tz` (IANA zone, default `UTC`). Bad values are
400.

```json
{
  "vehicleId": 1, "source": "teslamate", "unit": "bar",
  "bucket": "day", "timeZone": "America/Los_Angeles",
  "from": "2026-08-18T07:00:00.000Z", "to": "2026-11-16T20:00:00.000Z",
  "firstReadingAt": "2026-08-18T15:02:11.000Z", "lastReadingAt": "2026-11-16T19:41:05.000Z",
  "wheels": {
    "fl": [{ "start": "2026-08-18T07:00:00.000Z", "minBar": 2.9, "avgBar": 3.01,
             "maxBar": 3.1, "readings": 412, "firstAt": "…", "lastAt": "…",
             "peerReadings": 409, "peerDeltaBar": -0.02, "peerBar": 3.03, "peerWheels": 3 }],
    "fr": [], "rl": [], "rr": []
  }
}
```

- Each wheel has one point per local calendar day in `tz` (`bucket: "day"`),
  or per local ISO week starting Monday when the span from `from` (or the
  first reading) to `to` is over 400 days (`bucket: "week"`). `start` is the
  bucket's local midnight as a UTC instant.
- `minBar`, `avgBar` and `maxBar` are the bucket's lowest, mean and highest
  reading in bar. TeslaMate stores 0.1 bar steps; the mean is not rounded.
  Clients convert to psi for display.
- Values of zero or below, or above 10 bar, mean the sensor had no reading and
  are dropped.
- `peerReadings`, `peerDeltaBar` and `peerBar` compare each wheel with the
  others read at the same moment. Each TeslaMate `positions` row holds all four
  sensors read together. A wheel's value in a row counts only when at least two
  other wheels in that row also have plausible values. Its deviation is the
  wheel minus the mean of those other wheels. `peerReadings` is the number of
  such rows in the bucket, `peerDeltaBar` is their mean deviation, and
  `peerBar` is the mean of the other wheels' means. Both are null when
  `peerReadings` is 0. Each comparison uses only one row, so a sensor that
  misses the cold morning readings is not compared against them: its daily
  `minBar` can sit above its neighbours' while `peerDeltaBar` stays near 0.
  `peerWheels` is how many other wheels read in every one of those rows (2 or
  3); it is null when that number varied between rows or `peerReadings` is 0,
  so a client never names more tyres than took part.
  The server supplies these numbers only; it does not decide whether a tyre is
  low.
- Weekly points combine their days weighted by row count. `avgBar`,
  `peerDeltaBar` and `peerBar` are sums divided by counts over the whole week,
  never a mean of daily means.
- A bucket with no reading is absent, never zero, and nothing is interpolated.
  A wheel whose sensor never reported has an empty array. With no readings at
  all, every array is empty and `firstReadingAt`/`lastReadingAt` are null.
- Neither TeslaMate nor Fleet Telemetry records the door-placard recommended
  pressure, so the response has none. The app draws its fixed 2.5 bar low
  guide and labels it as a guide, not a recommendation.

No database change is needed: the API's existing read-only TeslaMate role
already reads `positions`. No deployment has been performed for this branch.

### Location age for nearby controls

Vehicle status includes optional `locationUpdatedAt`, the timestamp of the
position supplying `location`. It remains unchanged when a newer battery,
charging, or vehicle-state observation advances the overall `updatedAt`.
HomeLink uses coordinates only when this timestamp is present and no more than
five minutes old. A missing coordinate pair has `location` and
`locationUpdatedAt` both null; older servers without the timestamp cannot prove
nearby-control freshness.
