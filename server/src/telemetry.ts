import { createHash } from 'node:crypto';
import type { DB, Row } from './db';
import { ApiError, missing } from './errors';
import { timestamp, type ListInput } from './validation';
import { summaryPeriod } from './period';
import { FleetDrives, replacedDrive, overlappingWindows, resolveDriveSources, telemetryDriveVehicle, type Catalog, type Window } from './fleet-drives';
import { FleetSeries } from './fleet-series';
import { FleetCharges, chargeGroups, coveredCharge, failedCharge, limited, telemetryChargeId, telemetryChargeVehicle, type ChargeCatalog, type ChargeWindow } from './fleet-charges';
import { FleetLive, liveValues, teslamateCurrentMs, type LiveDrive, type LiveReading } from './fleet-live';
import { TireHistory, type TireInput } from './tires';
import { SpeedEfficiencyHistory, type SpeedEfficiencyInput } from './speed-efficiency';
import { computeRecords } from './records';
import { applyDriveEnergy, scoreFromStats, aggregateDriveScore } from './drive-parity';

export class Telemetry {
  /** `vehicleId` (VOLTA_VEHICLE_ID) limits the API to one TeslaMate car: other
   * cars are absent from the list and every route for them answers 404. */
  constructor(private sql: DB, private currency: string | null = null, private clock: () => Date = () => new Date(), private fleetEnabled = false,
    private log: (entry: object) => void = () => {}, private vehicleId: number | null = null) {}
  /** 404 for a car outside the configured one, exactly like a missing car. */
  visible(id: number) {
    if (this.vehicleId !== null && id !== this.vehicleId) throw missing();
  }
  private async fleetSession(kind: 'drive' | 'charge', id: number, window?: {car_id: number; start: Date; finish: Date}) {
    try { return await new FleetSeries(this.sql).session(kind,id,window); }
    catch {
      // Database errors may contain query text and values. Emit only a stable,
      // non-sensitive code while preserving the TeslaMate detail response.
      this.log({event:'fleet_series_failed',code:'telemetry_query_failed'});
      return null;
    }
  }
  /** Per-wheel pressure history (see tires.ts). */
  async tires(id: number, input: TireInput) { await this.vehicle(id); return new TireHistory(this.sql, this.clock).read(id, input); }
  /** Wh/km by speed band from recorded drive positions (see speed-efficiency.ts). */
  async speedEfficiency(id: number, input: SpeedEfficiencyInput) { await this.vehicle(id); return new SpeedEfficiencyHistory(this.sql, this.clock).read(id, input); }
  async vehicle(id: number) {
    this.visible(id);
    const [car] = await this.sql`SELECT id, efficiency FROM public.cars WHERE id = ${id}`;
    if (!car) throw missing();
    return car;
  }
  // Same modal, 0.001 kWh/km precision derivation as TeslaMate Battery Health.
  private efficiency() {
    const s = this.sql;
    return s`COALESCE((SELECT mode() WITHIN GROUP (ORDER BY round((cp.charge_energy_added / NULLIF(cp.end_rated_range_km - cp.start_rated_range_km, 0))::numeric, 3))
      FROM public.charging_processes cp WHERE cp.car_id = car.id AND cp.duration_min > 10 AND cp.end_battery_level <= 95
      AND cp.end_rated_range_km > cp.start_rated_range_km AND cp.charge_energy_added > 0), car.efficiency)`;
  }
  /** The rows status reads its battery reading from, joined per `car`: latest full poll, latest position
   * (last 24h, or within 15 minutes of that poll), and the newest sample of the open charging process.
   * Shared with `vehicles` so `hasData` can never disagree with status. */
  private batterySources() {
    return this.sql`LEFT JOIN LATERAL (SELECT * FROM public.positions WHERE car_id = car.id AND ideal_battery_range_km IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1) poll ON true
      LEFT JOIN LATERAL (
        (SELECT * FROM public.positions WHERE car_id=car.id AND date >= now() AT TIME ZONE 'UTC'-interval '24 hours' ORDER BY date DESC,id DESC LIMIT 1)
        UNION ALL (SELECT * FROM public.positions WHERE poll.date IS NOT NULL AND car_id=car.id AND date BETWEEN poll.date AND poll.date+interval '15 minutes' ORDER BY date DESC,id DESC LIMIT 1)
        ORDER BY date DESC,id DESC LIMIT 1
      ) p ON true
      LEFT JOIN LATERAL (SELECT * FROM public.charging_processes WHERE car_id = car.id AND end_date IS NULL ORDER BY start_date DESC, id DESC LIMIT 1) cp ON true
      LEFT JOIN LATERAL (SELECT * FROM public.charges WHERE charging_process_id = cp.id ORDER BY date DESC, id DESC LIMIT 1) ch ON true`;
  }
  async vehicles() {
    const rows = await this.sql`SELECT car.id, COALESCE(car.name, 'Tesla') AS name, car.model, car.trim_badging AS trim,
      car.exterior_color AS "exteriorColor", right(car.vin, 6) AS "vinSuffix",
      (SELECT version FROM public.updates WHERE car_id = car.id AND end_date IS NOT NULL ORDER BY end_date DESC, id DESC LIMIT 1) AS firmware,
      -- Exactly status's 409 condition over the same rows: says whether status has a battery reading now, not how fresh it is.
      (p.battery_level IS NOT NULL OR ch.battery_level IS NOT NULL) AS "hasData"
      FROM public.cars car JOIN public.car_settings cs ON cs.id = car.settings_id ${this.batterySources()}
      WHERE ${this.vehicleId}::integer IS NULL OR car.id = ${this.vehicleId}::integer ORDER BY car.display_priority, car.id`;
    if (this.fleetEnabled) {
      for (const row of rows) {
        if (row.hasData) continue;
        try {
          const live = liveValues(await new FleetLive(this.sql).read(row.id), this.clock());
          row.hasData = live?.values.batteryLevel != null;
        } catch { this.log({event:'fleet_live_failed',code:'telemetry_query_failed'}); }
      }
    }
    return rows;
  }
  async health() {
    try {
      const [row] = await this.sql`WITH polled AS MATERIALIZED (
        SELECT car.id, p.date FROM public.cars car LEFT JOIN LATERAL (
          SELECT date FROM public.positions WHERE car_id=car.id AND ideal_battery_range_km IS NOT NULL ORDER BY date DESC LIMIT 1
        ) p ON true), latest AS (
          SELECT p.date FROM polled car LEFT JOIN LATERAL (
            (SELECT date FROM public.positions WHERE car_id=car.id AND date >= now() AT TIME ZONE 'UTC'-interval '24 hours' ORDER BY date DESC LIMIT 1)
            UNION ALL (SELECT date FROM public.positions WHERE car.date IS NOT NULL AND car_id=car.id AND date BETWEEN car.date AND car.date+interval '15 minutes' ORDER BY date DESC LIMIT 1)
            ORDER BY date DESC LIMIT 1
          ) p ON true
        ) SELECT max(t) AS "lastDataAt" FROM (
          SELECT date AS t FROM latest UNION ALL (SELECT date FROM public.charges ORDER BY date DESC LIMIT 1)
          UNION ALL SELECT max(start_date) FROM public.states
        ) data`;
      return { ok: true, version: '0.1.0', teslamate: { reachable: true, lastDataAt: row?.lastDataAt ?? null } };
    } catch { return { ok: false, version: '0.1.0', teslamate: { reachable: false, lastDataAt: null } }; }
  }
  async status(id: number) {
    await this.vehicle(id);
    const s = this.sql;
    const [row] = await s`SELECT p.*, poll.usable_battery_level AS polled_usable, poll.rated_battery_range_km AS polled_rated,
      poll.date AS polled_at, poll.est_battery_range_km AS polled_est, poll.inside_temp AS polled_inside, poll.outside_temp AS polled_outside,
      poll.is_climate_on AS polled_climate, poll.driver_temp_setting AS polled_driver_temp, st.state, st.start_date AS state_at,
      d.id AS active_drive_id, d.start_date AS drive_at, cp.id AS charge_id, cp.start_date AS charge_at,
      u.id AS update_id, u.start_date AS update_at, ch.date AS charge_sample_at, ch.battery_level AS charge_battery,
      ch.usable_battery_level AS charge_usable, ch.rated_battery_range_km AS charge_range, ch.charger_power,
      (SELECT version FROM public.updates WHERE car_id = ${id} AND end_date IS NOT NULL ORDER BY end_date DESC, id DESC LIMIT 1) AS firmware,
      (SELECT end_date FROM public.updates WHERE car_id = ${id} AND end_date IS NOT NULL ORDER BY end_date DESC,id DESC LIMIT 1) AS firmware_at,
      a.display_name AS address, g.name AS place_name
      FROM public.cars car
      ${this.batterySources()}
      LEFT JOIN LATERAL (SELECT * FROM public.states WHERE car_id = car.id ORDER BY start_date DESC, id DESC LIMIT 1) st ON true
      LEFT JOIN LATERAL (SELECT * FROM public.drives WHERE car_id = car.id AND end_date IS NULL ORDER BY start_date DESC, id DESC LIMIT 1) d ON true
      LEFT JOIN LATERAL (SELECT * FROM public.updates WHERE car_id = car.id AND end_date IS NULL ORDER BY start_date DESC, id DESC LIMIT 1) u ON true
      -- TeslaMate geocodes only where a charge or drive ends: name the car's spot after the
      -- newest one recorded within 50 m of it (its own position first). Never geocoded here.
      LEFT JOIN LATERAL (SELECT c.address_id FROM (
          SELECT cp.address_id, cp.position_id, cp.start_date AS at FROM public.charging_processes cp WHERE cp.car_id = car.id AND cp.address_id IS NOT NULL
          UNION ALL SELECT dr.end_address_id, dr.end_position_id, dr.end_date FROM public.drives dr WHERE dr.car_id = car.id AND dr.end_address_id IS NOT NULL
        ) c JOIN public.positions cpos ON cpos.id = c.position_id
        WHERE c.position_id = p.id OR 6371000 * 2 * asin(least(1.0, sqrt(power(sin(radians((cpos.latitude-p.latitude)/2)),2) + cos(radians(p.latitude))*cos(radians(cpos.latitude))*power(sin(radians((cpos.longitude-p.longitude)/2)),2)))) <= 50
        ORDER BY c.position_id = p.id DESC, c.at DESC LIMIT 1) loc ON true
      LEFT JOIN public.addresses a ON a.id = loc.address_id
      LEFT JOIN LATERAL (SELECT name FROM public.geofences WHERE
        6371000 * 2 * asin(least(1.0, sqrt(power(sin(radians((latitude-p.latitude)/2)),2) + cos(radians(p.latitude))*cos(radians(latitude))*power(sin(radians((longitude-p.longitude)/2)),2)))) <= radius
        ORDER BY radius, id LIMIT 1) g ON true
      WHERE car.id = ${id}`;
    let live = null;
    if (this.fleetEnabled) {
      try { live = liveValues(await new FleetLive(s).read(id), this.clock()); }
      catch { this.log({event:'fleet_live_failed',code:'telemetry_query_failed'}); }
    }
    if (!row || (row.battery_level == null && row.charge_battery == null && live?.values.batteryLevel == null)) throw new ApiError(409, 'data_unavailable', 'TeslaMate has not recorded a battery observation for this vehicle');
    const chargeNewer = row.charge_sample_at && (!row.date || row.charge_sample_at >= row.date);
    const updatedAt = [live?.values.batteryLevel != null ? new Date(live.by.get('BatteryLevel')!.source_ts) : null, row.date, row.state_at, row.drive_at, row.charge_at, row.charge_sample_at, row.update_at].filter(Boolean).sort((a, b) => +b - +a)[0];
    // Historical fields remain timestamped; logger reachability cannot prove live Tesla connectivity.
    const state = row.update_id ? 'updating' : row.active_drive_id ? 'driving' : row.charge_id ? 'charging' : row.state ?? 'offline';
    const result = { vehicleId: id, state, updatedAt,
      batteryLevel: chargeNewer ? row.charge_battery ?? row.battery_level : row.battery_level ?? row.charge_battery,
      usableBatteryLevel: chargeNewer ? row.charge_usable : row.polled_usable ?? null,
      ratedRangeKm: chargeNewer ? row.charge_range : row.polled_rated ?? null,
      estRangeKm: row.polled_est ?? null, chargeLimit: null, chargingState: row.charge_id ? 'charging' : null,
      chargerPowerKw: row.charge_id ? row.charger_power ?? null : null, minutesToFull: null,
      chargeEnergyAddedKwh: null as number | null, chargerVoltage: null as number | null, chargerCurrentA: null as number | null,
      fastCharger: null as boolean | null, chargeCableType: null as string | null, chargeReadyAt: null as Date | null,
      chargeStartedAt: (row.charge_id ? row.charge_at : null) as Date | null, chargeStartObserved: null as boolean | null, activeChargeId: (row.charge_id ?? null) as number | null,
      insideTempC: row.polled_inside ?? null, outsideTempC: row.polled_outside ?? null, climateOn: row.polled_climate ?? null,
      driverTempSettingC: row.polled_driver_temp ?? null, locked: null, sentryMode: null, odometerKm: row.odometer ?? null,
      // Location age is independent of fresh battery/charge/state observations.
      locationUpdatedAt: row.latitude == null || row.longitude == null ? null : row.date ?? null,
      location: row.latitude == null || row.longitude == null ? null : { latitude: row.latitude, longitude: row.longitude, heading: null, address: row.address ?? null, placeName: row.place_name ?? null }, firmware: row.firmware ?? null };
    const liveDrive = this.liveDrive(row, live?.drive ?? null, live?.movementAt ?? null);
    if (!live) return liveDrive ? {...result, liveDrive} : result;
    const sources: Record<string,string> = {batteryLevel:'BatteryLevel',usableBatteryLevel:'Soc',ratedRangeKm:'RatedRange',estRangeKm:'EstBatteryRange',chargeLimit:'ChargeLimitSoc',insideTempC:'InsideTemp',outsideTempC:'OutsideTemp',climateOn:'HvacPower',driverTempSettingC:'HvacLeftTemperatureRequest',odometerKm:'Odometer',firmware:'Version',packTempMaxC:'ModuleTempMax',packTempMinC:'ModuleTempMin',locked:'Locked',sentryMode:'SentryMode',chargePortDoorOpen:'ChargePortDoorOpen',chargePortLatch:'ChargePortLatch',energyRemainingKwh:'EnergyRemaining'};
    for (const [key,value] of Object.entries(live.values)) {
      const field = sources[key];
      if (field && value == null) {
        (result as Record<string,unknown>)[key] ??= null;
        continue;
      }
      const baseline = ['batteryLevel','usableBatteryLevel','ratedRangeKm'].includes(key) && chargeNewer ? row.charge_sample_at : key === 'firmware' ? row.firmware_at : key === 'odometerKm' || key === 'batteryLevel' ? row.date : row.polled_at;
      // A connected change-only stream carries current values regardless of
      // per-field age; disconnected overlapping metrics compete by timestamp.
      const sample = field && live.by.get(field);
      if (!field || result[key as keyof typeof result] == null || live.freshness.connected || (sample && (!baseline || +new Date(sample.source_ts) >= +new Date(baseline)))) {
        (result as Record<string,unknown>)[key] = ['batteryLevel','usableBatteryLevel','chargeLimit'].includes(key) && typeof value === 'number' ? Math.round(value) : value;
        if (sample && (!result.updatedAt || +new Date(sample.source_ts) > +result.updatedAt)) result.updatedAt = new Date(sample.source_ts);
      }
    }
    // During cabin overheat protection the user's climate state is unknown; a
    // TeslaMate reading from before it must not report climate on.
    const hvac = live.by.get('HvacPower');
    if (live.overheatProtect && hvac && (live.freshness.connected || !row.polled_at || +new Date(hvac.source_ts) >= +new Date(row.polled_at))) result.climateOn = null;
    // Fleet Telemetry knows the charge state minutes before TeslaMate opens a
    // process. A connected stream's change-only state is current; a disconnected
    // one wins only when newer than everything TeslaMate recorded since.
    const charge = live.charge, recorded = [row.date, row.state_at, row.drive_at, row.charge_at, row.charge_sample_at].filter(Boolean).map(t => +new Date(t));
    if (charge.state && charge.at && (live.freshness.connected || +charge.at >= Math.max(0, ...recorded))) {
      const charging = charge.state === 'charging', session = charging || charge.state === 'complete' || charge.state === 'stopped';
      if (charging && state !== 'updating' && state !== 'driving') result.state = 'charging';
      else if (!charging && state === 'charging') result.state = row.state && row.state !== 'charging' ? row.state : 'online';
      // Time to full counts down from when the car estimated it; an estimate
      // already past is no estimate.
      const readyAt = charging && charge.readyAt && +charge.readyAt > +this.clock() ? charge.readyAt : null;
      if (charge.observedAt && (!result.updatedAt || +charge.observedAt > +result.updatedAt)) result.updatedAt = charge.observedAt;
      Object.assign(result, { chargingState: charge.state, chargerPowerKw: charging ? charge.powerKw : null,
        minutesToFull: readyAt ? Math.round((+readyAt - +this.clock()) / 60_000) : null, chargeReadyAt: readyAt,
        chargeEnergyAddedKwh: session ? charge.energyAddedKwh : null, chargerVoltage: charging ? charge.voltage : null,
        chargerCurrentA: charging ? charge.currentA : null, fastCharger: session ? charge.fast : null,
        chargeCableType: session ? charge.cableType : null, chargeStartedAt: session ? charge.startedAt : null,
        chargeStartObserved: session && charge.startedAt ? charge.startObserved : null,
        activeChargeId: session && charge.startedAt ? telemetryChargeId(id, charge.startedAt) : charging && row.charge_id ? row.charge_id : null });
    }
    return {...result,tpms:live.tpms,telemetryFreshness:live.freshness,...(liveDrive ? {liveDrive} : {})};
  }
  /** What the car is doing on the road: the stream's gear, speed and pack
   * power, or the open TeslaMate drive's newest position. Per value, a
   * current reading beats a stale one, then the newer one wins. Null when
   * nothing is known. */
  /** The stream's drive values merged with TeslaMate's open-drive position.
   * `movementAt` is the stream's newest position report: a TeslaMate reading
   * from before it is older evidence and never holds now over it, and only a
   * speed observed after it can end the stream's quiet span. */
  private liveDrive(row: Row, stream: LiveDrive | null, movementAt: Date | null): LiveDrive | null {
    const now = +this.clock();
    const position = row.active_drive_id != null && row.drive_id === row.active_drive_id && row.date && +new Date(row.date) <= now ? row : null;
    const newer = (at: Date) => !movementAt || +at > +movementAt;
    const recorded = (v: unknown): LiveReading<number> | null => position && typeof v === 'number' && Number.isFinite(v)
      ? { value: v, observedAt: new Date(position.date),
          current: now - +new Date(position.date) <= teslamateCurrentMs && newer(new Date(position.date)), source: 'teslamate' } : null;
    const pick = <T>(a: LiveReading<T> | null, b: LiveReading<T> | null) => !a || !b ? a ?? b
      : a.current !== b.current ? (a.current ? a : b) : +b.observedAt > +a.observedAt ? b : a;
    const speedKph = pick(stream?.speedKph ?? null, recorded(row.speed == null ? null : Number(row.speed)));
    const powerKw = pick(stream?.powerKw ?? null, recorded(row.power == null ? null : Number(row.power)));
    const gear = stream?.gear ?? null;
    // Only a current speed observed after the stream's last report says more than its silence.
    const quiet = speedKph?.current && newer(speedKph.observedAt) ? null : stream?.quiet ?? null;
    return gear || speedKph || powerKw || quiet ? { gear, speedKph, powerKw, quiet } : null;
  }
  private driveSelect(source = this.sql`public.drives`) {
    const s = this.sql, efficiency = s`eff.value`;
    return s`WITH rated_efficiency AS MATERIALIZED (SELECT car.id, ${this.efficiency()} AS value FROM public.cars car)
      SELECT d.id, to_char(d.start_date, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "_cursorStart", d.start_date AS start, d.end_date AS end,
      COALESCE(startpoint.latitude,live_start.latitude) AS "startLatitude",COALESCE(startpoint.longitude,live_start.longitude) AS "startLongitude",
      COALESCE(endpoint.latitude,live.latitude) AS "endLatitude",COALESCE(endpoint.longitude,live.longitude) AS "endLongitude",
      COALESCE(sg.name, sa.display_name) AS "startAddress", COALESCE(eg.name, ea.display_name) AS "endAddress",
      COALESCE(NULLIF(sa.city,''), NULLIF(sg.name,''), NULLIF(sa.neighbourhood,''), NULLIF(sa.name,'')) AS "startCity",
      COALESCE(NULLIF(ea.city,''), NULLIF(eg.name,''), NULLIF(ea.neighbourhood,''), NULLIF(ea.name,'')) AS "endCity",
      ${efficiency} * 1000 AS "ratedWhPerKm",
      COALESCE(d.distance, COALESCE(d.end_km, ep.odometer) - COALESCE(d.start_km, sp.odometer)) AS "distanceKm",
      COALESCE(d.duration_min, extract(epoch FROM (COALESCE(d.end_date, now() AT TIME ZONE 'UTC') - d.start_date))/60) AS "durationMin",
      sp.battery_level AS "startBatteryLevel", ep.battery_level AS "endBatteryLevel",
      (COALESCE(d.start_rated_range_km, first_range.rated_battery_range_km) - COALESCE(d.end_rated_range_km, last_range.rated_battery_range_km)) * ${efficiency} AS "energyUsedKwh",
      (COALESCE(d.start_rated_range_km, first_range.rated_battery_range_km) - COALESCE(d.end_rated_range_km, last_range.rated_battery_range_km)) * ${efficiency} * 1000 / NULLIF(COALESCE(d.distance, COALESCE(d.end_km, ep.odometer) - COALESCE(d.start_km, sp.odometer)), 0) AS "efficiencyWhPerKm",
      d.speed_max AS "maxSpeedKph", COALESCE(d.distance, COALESCE(d.end_km, ep.odometer) - COALESCE(d.start_km, sp.odometer)) * 60 / NULLIF(COALESCE(d.duration_min, extract(epoch FROM(COALESCE(d.end_date, now() AT TIME ZONE 'UTC')-d.start_date))/60),0) AS "avgSpeedKph", d.outside_temp_avg AS "outsideTempAvgC"
      FROM ${source} d JOIN rated_efficiency eff ON eff.id = d.car_id
      LEFT JOIN public.positions startpoint ON startpoint.id = d.start_position_id
      LEFT JOIN LATERAL (SELECT * FROM public.positions WHERE d.start_position_id IS NULL AND drive_id = d.id AND odometer IS NOT NULL ORDER BY date, id LIMIT 1) live_start ON true
      LEFT JOIN LATERAL (SELECT COALESCE(startpoint.odometer, live_start.odometer) AS odometer, COALESCE(startpoint.battery_level, live_start.battery_level) AS battery_level,
        COALESCE(startpoint.rated_battery_range_km, live_start.rated_battery_range_km) AS rated_battery_range_km) sp ON true
      LEFT JOIN public.positions endpoint ON endpoint.id = d.end_position_id
      LEFT JOIN LATERAL (SELECT * FROM public.positions WHERE d.end_position_id IS NULL AND drive_id = d.id ORDER BY date DESC, id DESC LIMIT 1) live ON true
      LEFT JOIN LATERAL (SELECT COALESCE(endpoint.odometer, live.odometer) AS odometer, COALESCE(endpoint.battery_level, live.battery_level) AS battery_level, COALESCE(endpoint.rated_battery_range_km, live.rated_battery_range_km) AS rated_battery_range_km) ep ON true
      LEFT JOIN LATERAL (SELECT rated_battery_range_km FROM public.positions WHERE d.start_rated_range_km IS NULL AND drive_id = d.id AND rated_battery_range_km IS NOT NULL AND date<=d.start_date+interval '120 seconds' ORDER BY date, id LIMIT 1) first_range ON true
      LEFT JOIN LATERAL (SELECT rated_battery_range_km FROM public.positions WHERE d.end_rated_range_km IS NULL AND drive_id = d.id AND rated_battery_range_km IS NOT NULL AND date>=COALESCE(d.end_date,now() AT TIME ZONE 'UTC')-interval '120 seconds' ORDER BY date DESC, id DESC LIMIT 1) last_range ON true
      LEFT JOIN public.addresses sa ON sa.id = d.start_address_id LEFT JOIN public.addresses ea ON ea.id = d.end_address_id
      LEFT JOIN public.geofences sg ON sg.id = d.start_geofence_id LEFT JOIN public.geofences eg ON eg.id = d.end_geofence_id`;
  }
  requireDrive(row: Row) {
    if (row.distanceKm == null || row.durationMin == null) throw new ApiError(409, 'data_unavailable', 'TeslaMate has not recorded distance or duration for this drive');
  }
  private measurableDrive() {
    return this.sql`CASE WHEN d.distance IS NOT NULL THEN true ELSE
      COALESCE(d.start_km, (SELECT odometer FROM public.positions WHERE id = d.start_position_id),
        (SELECT odometer FROM public.positions WHERE d.start_position_id IS NULL AND drive_id = d.id AND odometer IS NOT NULL ORDER BY date, id LIMIT 1)) IS NOT NULL
      AND COALESCE(d.end_km, (SELECT odometer FROM public.positions WHERE id = d.end_position_id),
        (SELECT odometer FROM public.positions WHERE d.end_position_id IS NULL AND drive_id = d.id ORDER BY date DESC, id DESC LIMIT 1)) IS NOT NULL END`;
  }
  private async driveCatalog(id: number) {
    if (!this.fleetEnabled) return null;
    try { return await new FleetDrives(this.sql).catalog(id); }
    catch { this.log({event:'fleet_drives_failed',code:'telemetry_query_failed'}); return null; }
  }
  /** `energyOnly` (records): resolve exactly as summary does (lean derivation),
   * then recover TeslaMate energy only, skipping scores; a failed recovery
   * leaves energy unknown instead of failing the request, as the list does. */
  private async mergedDrives(id: number, q: ListInput, catalog: Catalog, enrich = true, previews = true, energyOnly = false) {
    // Fetch only TeslaMate identities before merging, so pagination applies
    // to the complete set rather than two independently truncated pages.
    const [legacy,[rated]] = await Promise.all([this.sql`SELECT id,start_date AS start,end_date AS end,
      to_char(start_date,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "_cursorStart" FROM public.drives d
      WHERE car_id=${id} AND ${this.measurableDrive()}`,
      this.sql`SELECT ${this.efficiency()}*1000 AS value FROM public.cars car WHERE id=${id}`]);
    const fleetStore=new FleetDrives(this.sql),cache=new Map<number,Row>(),loading=new Map<number,Promise<void>>();
    const matches=(r:Row)=>(!q.from || r._cursorStart>=q.from) && (!q.to || r._cursorStart<q.to)
      && (!q.before || r._cursorStart<q.before || (r._cursorStart===q.before && r.id<q.beforeId!));
    const candidates: Row[]=[...legacy.filter(matches),...catalog.windows.filter(matches)];
    candidates.sort((a,b)=>b._cursorStart.localeCompare(a._cursorStart) || b.id-a.id);
    const rows: Row[]=[];
    const lean=enrich && !previews,load=(windows: Window[])=>fleetStore.rows(id,windows,rated?.value ?? null,catalog.gaps,enrich && previews,!enrich,lean)
      .then(found=>{for (const row of found) cache.set(row.id,row);});
    const hydrate=async(windows: Window[])=>{
      const missing=windows.filter(w=>!cache.has(w.id) && !loading.has(w.id));
      if (missing.length) await load(missing);
      await Promise.all(windows.map(w=>loading.get(w.id)));
    };
    // Summary totals visit every in-range window: load them two at a time
    // ahead of the resolution loop, so database waits overlap derivation.
    if (lean) {
      const next=limited(2,(w: Window)=>cache.has(w.id) ? Promise.resolve() : load([w]));
      for (const w of candidates) if (w.id<0) {
        const pending=next(w as Window);
        // Awaited by hydrate; never an unhandled rejection meanwhile.
        pending.catch(()=>{}); loading.set(w.id,pending);
      }
    }
    const shown=new Map<number,boolean>();
    const resolve=async(seed: Row)=>{
      if (shown.has(seed.id)) return shown.get(seed.id)!;
      const windows=new Map<number,Window>(),tm=new Map<number,Row>(),pending: Window[]=[];
      const add=(w:Window)=>{if (!windows.has(w.id)) {windows.set(w.id,w);pending.push(w);}};
      if (seed.id<0) add(seed as Window);
      else {tm.set(seed.id,seed);for (const w of overlappingWindows(seed,catalog.windows)) add(w);}
      for (let i=0;i<pending.length;i++) {
        const w=pending[i]!;
        for (const row of legacy) if (+row.start<+w.end && (!row.end || +row.end>+w.start) && !tm.has(row.id)) {
          tm.set(row.id,row);for (const other of overlappingWindows(row,catalog.windows)) add(other);
        }
      }
      const ordered=[...windows.values()].sort((a,b)=>a._cursorStart.localeCompare(b._cursorStart) || a.id-b.id);
      await hydrate(ordered);
      const measured=new Set(ordered.filter(w=>cache.has(w.id) && cache.get(w.id)!._omitReason !== 'unknown').map(w=>w.id));
      const selected=resolveDriveSources([...tm.values()],ordered,measured,catalog);
      for (const row of [...tm.values(),...ordered]) shown.set(row.id,selected.has(row.id));
      return shown.get(seed.id)!;
    };
    // Resolve complete connected groups BEFORE date/cursor filtering. A
    // hidden row from either source can never suppress another visible trip.
    for (const candidate of candidates) {
      if (rows.length>q.limit) break;
      if (!await resolve(candidate)) continue;
      if (candidate.id<0) {
        const row=cache.get(candidate.id);
        if (row && !row._omitReason) {const {_omitReason,...fields}=row;rows.push(fields);}
      } else rows.push(candidate);
    }
    const ids=rows.filter(r=>r.id>0).map(r=>r.id);
    const tm=ids.length ? await this.sql`${this.driveSelect(this.sql`(SELECT * FROM public.drives WHERE id=ANY(${ids}::integer[]))`)}` : [];
    const byId=new Map(tm.map(r=>[r.id,r]));
    if (energyOnly) await this.recoverDriveEnergy(tm);
    else if (enrich) await this.enrichDrives(tm,previews);
    else {
      const missing=tm.filter(r=>!(r.energyUsedKwh>0)).map(r=>r.id);
      const fallback=missing.length ? await new FleetSeries(this.sql).driveEnergy(missing) : new Map();
      for (const row of tm) applyDriveEnergy(row,fallback.get(row.id));
    }
    return rows.map(r=>r.id>0 ? byId.get(r.id)! : r).filter(Boolean);
  }
  async drives(id: number, q: ListInput) {
    const catalog=await this.driveCatalog(id);
    if (catalog?.windows.length) {
      const rows=await this.mergedDrives(id,q,catalog);
      return rows.map(({path,telemetry,elevationGainM,...row})=>row);
    }
    const source = this.sql`(SELECT d.* FROM public.drives d WHERE car_id = ${id} AND ${this.measurableDrive()}
      AND (${q.from}::timestamp IS NULL OR start_date >= ${q.from}::timestamp)
      AND (${q.to}::timestamp IS NULL OR start_date < ${q.to}::timestamp)
      AND (${q.before}::timestamp IS NULL OR (start_date, id::bigint) < (${q.before}::timestamp, ${q.beforeId}::bigint))
      ORDER BY start_date DESC, id DESC LIMIT ${q.limit + 1})`;
    const rows = await this.sql`${this.driveSelect(source)} ORDER BY d.start_date DESC, d.id DESC`;
    await this.enrichDrives(rows);
    return rows;
  }
  async drive(id: number) {
    if (id<0) {
      const vehicle=telemetryDriveVehicle(id);
      this.visible(vehicle);
      const catalog=await this.driveCatalog(vehicle),window=catalog?.windows.find(w=>w.id===id);
      if (!window || !catalog) throw missing();
      const [rated]=await this.sql`SELECT ${this.efficiency()}*1000 AS value FROM public.cars car WHERE id=${vehicle}`;
      const [row]=await new FleetDrives(this.sql).rows(vehicle,[window],rated?.value ?? null,catalog.gaps);
      if (!row || row._omitReason) throw missing();
      const {_cursorStart,_omitReason,...fields}=row;
      fields.telemetry=await new FleetSeries(this.sql).session('drive',id,{car_id:vehicle,start:window.start,finish:window.end});
      return fields;
    }
    const [summary] = await this.sql`${this.driveSelect()} WHERE d.id = ${id} AND (${this.vehicleId}::integer IS NULL OR d.car_id = ${this.vehicleId}::integer)`;
    if (!summary) throw missing();
    const path = await this.sql`SELECT date AS t, latitude, longitude, speed AS "speedKph", power AS "powerKw", elevation AS "elevationM", battery_level AS "batteryLevel" FROM public.positions WHERE drive_id = ${id} ORDER BY date, id`;
    const [elevation] = await this.sql`SELECT ascent AS "elevationGainM" FROM public.drives WHERE id = ${id}`;
    await this.enrichDrives([summary]);
    const { _cursorStart, ...fields } = summary;
    this.requireDrive(fields);
    return { ...fields, path, elevationGainM: elevation?.elevationGainM ?? null,
      ...(this.fleetEnabled ? {telemetry:await this.fleetSession('drive',id)} : {}) };
  }
  async serviceOdometer(id: number) {
    const [tm] = await this.sql`SELECT km AS "odometerKm",t AS "recordedAt" FROM (
      (SELECT odometer AS km,date AS t FROM public.positions WHERE car_id=${id} AND odometer>=0 AND date<=now() AT TIME ZONE 'UTC' ORDER BY date DESC,id DESC LIMIT 1)
      UNION ALL
      (SELECT end_km,end_date FROM public.drives WHERE car_id=${id} AND end_km>=0 AND end_date<=now() AT TIME ZONE 'UTC' ORDER BY end_date DESC,id DESC LIMIT 1)
    ) observations ORDER BY t DESC LIMIT 1`;
    let result = { odometerKm: tm?.odometerKm ?? null, recordedAt: tm?.recordedAt ?? null, source: tm ? 'teslamate' : null };
    if (this.fleetEnabled) {
      try {
        const [binding] = await this.sql`SELECT b.vin_digest,c.vin FROM volta_telemetry.api_vehicle_bindings b JOIN public.cars c ON c.id=b.vehicle_id WHERE b.vehicle_id=${id}`;
        if (binding?.vin && /^[A-HJ-NPR-Z0-9]{17}$/.test(binding.vin) && binding.vin_digest === createHash('sha256').update('volta-telemetry-vin-binding-v1\0').update(binding.vin).digest('hex')) {
          const [live] = await this.sql`SELECT odometer_km AS "odometerKm",source_ts AS "recordedAt" FROM volta_telemetry.service_odometer WHERE vehicle_id=${id} AND source_ts<=now() ORDER BY source_ts DESC LIMIT 1`;
          if (live?.odometerKm != null && live.odometerKm >= 0 && (!result.recordedAt || new Date(live.recordedAt)>new Date(result.recordedAt))) result = { odometerKm: live.odometerKm, recordedAt: live.recordedAt, source: 'fleet_telemetry' };
        }
      } catch { this.log({event:'service_odometer_unavailable',category:'optional_telemetry'}); }
    }
    return result;
  }
  private chargeLocationKey() {
    return this.sql`CASE WHEN cp.geofence_id IS NOT NULL THEN 'g:'||cp.geofence_id
      WHEN cp.address_id IS NOT NULL THEN 'a:'||cp.address_id ELSE 's:'||cp.id END`;
  }
  async chargerLocations(id: number) {
    return this.sql`WITH sessions AS (
      SELECT ${this.chargeLocationKey()} AS id,cp.start_date,cp.cost,cp.charge_energy_added AS energy,
        COALESCE(g.name,a.display_name,'Recorded charging location') AS name,
        COALESCE(g.latitude,p.latitude,a.latitude) AS latitude,COALESCE(g.longitude,p.longitude,a.longitude) AS longitude,
        cp.charge_energy_used/NULLIF(cp.duration_min/60.0,0) AS power
      FROM public.charging_processes cp LEFT JOIN public.geofences g ON g.id=cp.geofence_id
      LEFT JOIN public.addresses a ON a.id=cp.address_id LEFT JOIN public.positions p ON p.id=cp.position_id WHERE cp.car_id=${id}
    ) SELECT id,max(name) AS name,
      (array_agg(latitude ORDER BY start_date DESC) FILTER(WHERE latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180))[1] AS latitude,
      (array_agg(longitude ORDER BY start_date DESC) FILTER(WHERE latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180))[1] AS longitude,
      count(*)::integer AS "sessionCount",max(start_date) AS "lastVisit",
      CASE WHEN count(energy)=count(*) THEN sum(energy) END AS "energyAddedKwh",
      avg(power) AS "avgPowerKw",count(power)::integer AS "powerSessionCount",
      CASE WHEN count(cost)=count(*) THEN sum(cost) END AS cost,${this.currency}::text AS currency
      FROM sessions GROUP BY id ORDER BY "lastVisit" DESC,id`;
  }
  async chargerSessions(id: number, location: string, q: ListInput) {
    return this.sql`${this.chargeSelect()} WHERE cp.car_id=${id} AND ${this.chargeLocationKey()}=${location}
      AND (${q.from}::timestamp IS NULL OR cp.start_date>=${q.from}::timestamp)
      AND (${q.to}::timestamp IS NULL OR cp.start_date<${q.to}::timestamp)
      AND (${q.before}::timestamp IS NULL OR (cp.start_date,cp.id)<(${q.before}::timestamp,${q.beforeId}::integer))
      ORDER BY cp.start_date DESC,cp.id DESC LIMIT ${q.limit+1}`;
  }
  /** One bounded route query per page; no per-drive detail fetch or geocoder. */
  /** Fleet energy for TeslaMate drives without usable rated-range energy. A
   * failed lookup logs a stable code and leaves those drives unmeasured. */
  private async fleetDriveEnergy(rows: Row[]) {
    const energy = new Map<number, { energy: number | null; source: string | null }>();
    const missingEnergyIds = rows.filter(r => r.energyUsedKwh == null || !Number.isFinite(r.energyUsedKwh)
      || r.energyUsedKwh < 0 || (r.distanceKm > 0 && r.energyUsedKwh === 0)).map(r => r.id);
    if (!this.fleetEnabled) return energy;
    // driveEnergy builds one UNION ALL branch per drive; a whole history (records)
    // exceeds PostgreSQL's stack depth, so look up at most one list page's worth
    // at a time. A failed batch leaves only its own drives unmeasured.
    for (let i = 0; i < missingEnergyIds.length; i += Telemetry.energyBatch) {
      try { for (const [id, value] of await new FleetSeries(this.sql).driveEnergy(missingEnergyIds.slice(i, i + Telemetry.energyBatch))) energy.set(id, value); }
      catch { this.log({event:'drive_energy_failed',code:'telemetry_query_failed'}); }
    }
    return energy;
  }
  /** Larger than any list page (limit ≤ 100, plus one), so lists stay one lookup. */
  static energyBatch = 200;
  /** The list's energy recovery and normalization only, without scores or previews. */
  private async recoverDriveEnergy(rows: Row[]) {
    if (!rows.length) return;
    const energy = await this.fleetDriveEnergy(rows);
    for (const row of rows) applyDriveEnergy(row, energy.get(row.id));
  }
  private async enrichDrives(rows: Row[], previews = true) {
    if (!rows.length) return;
    const ids = rows.map(r => r.id);
    // One cumulative pass, including charge events before drive events at equal
    // timestamps. Summary/mileage never invoke enrichment or compute prices.
    const rates = this.currency == null || !previews ? [] : await this.sql`WITH requested AS MATERIALIZED (
      SELECT id,car_id,start_date FROM public.drives WHERE id=ANY(${ids}::integer[])
    ), events AS (
      SELECT cp.car_id,cp.end_date AS t,0 AS kind,NULL::integer AS id,cp.cost,cp.charge_energy_added AS energy
      FROM public.charging_processes cp
      WHERE cp.car_id IN (SELECT car_id FROM requested) AND cp.end_date IS NOT NULL
        AND cp.end_date<=(SELECT max(start_date) FROM requested)
        AND cp.cost IS NOT NULL AND cp.cost>=0 AND cp.charge_energy_added>0
      UNION ALL SELECT car_id,start_date,1,id,0,0 FROM requested
    ), running AS (
      SELECT id,kind,sum(cost) OVER w / NULLIF(sum(energy) OVER w,0) AS rate
      FROM events WINDOW w AS (PARTITION BY car_id ORDER BY t,kind RANGE UNBOUNDED PRECEDING)
    ) SELECT id,rate FROM running WHERE kind=1`;
    const rateById = new Map(rates.map(r => [r.id,r.rate]));
    // Seek at 63 time targets plus the final point. Only this small subset is
    // windowed. For exact gaps, only the last point of each 120-second bucket
    // can begin a >120s gap; seek its successor rather than windowing all GPS.
    const routes: Row[] = previews ? await this.sql`WITH bounds AS MATERIALIZED (
      SELECT d.id AS drive_id,first.date AS start,last.date AS finish,last.id AS last_id
      FROM public.drives d
      CROSS JOIN LATERAL (SELECT date FROM public.positions WHERE drive_id=d.id
        AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 ORDER BY date,id LIMIT 1) first
      CROSS JOIN LATERAL (SELECT date,id FROM public.positions WHERE drive_id=d.id
        AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 ORDER BY date DESC,id DESC LIMIT 1) last
      WHERE d.id=ANY(${ids}::integer[])
    ), selected AS MATERIALIZED (
      SELECT DISTINCT b.drive_id,p.id,p.date AS t,p.latitude,p.longitude
      FROM bounds b CROSS JOIN generate_series(0,62) n
      CROSS JOIN LATERAL (SELECT id,date,latitude,longitude FROM public.positions
        WHERE drive_id=b.drive_id AND date>=b.start+(b.finish-b.start)*(n/62.0)
        AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 ORDER BY date,id LIMIT 1) p
      UNION SELECT b.drive_id,p.id,p.date,p.latitude,p.longitude FROM bounds b JOIN public.positions p ON p.id=b.last_id
    ), gaps AS MATERIALIZED (
      SELECT b.drive_id,p.date AS start,next.date AS finish
      FROM bounds b CROSS JOIN LATERAL generate_series(b.start,b.finish,interval '120 seconds') bucket(t)
      CROSS JOIN LATERAL (SELECT date,id FROM public.positions WHERE drive_id=b.drive_id
        AND date>=bucket.t AND date<bucket.t+interval '120 seconds'
        AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 ORDER BY date DESC,id DESC LIMIT 1) p
      CROSS JOIN LATERAL (SELECT date FROM public.positions WHERE drive_id=b.drive_id AND date>p.date
        AND latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 ORDER BY date,id LIMIT 1) next
      WHERE next.date-p.date>interval '120 seconds'
    ), ordered AS (
      SELECT *,lag(t) OVER(PARTITION BY drive_id ORDER BY t,id) AS previous FROM selected
    ) SELECT drive_id,t,latitude,longitude,EXISTS(SELECT 1 FROM gaps g
      WHERE g.drive_id=o.drive_id AND g.start>=o.previous AND g.finish<=o.t) AS "routeBreakBefore"
      FROM ordered o ORDER BY drive_id,t,id` : [];
    const energy = await this.fleetDriveEnergy(rows);
    const stats=await this.sql`WITH buckets AS (
      SELECT drive_id,to_timestamp(floor(extract(epoch FROM date)/5)*5) AT TIME ZONE 'UTC' AS date,avg(speed) AS speed
      FROM public.positions WHERE drive_id=ANY(${ids}::integer[]) AND speed IS NOT NULL GROUP BY 1,2
    ), points AS (
      SELECT drive_id,date,speed,lag(date) OVER w AS previous_date,lag(speed) OVER w AS previous_speed
      FROM buckets WINDOW w AS (PARTITION BY drive_id ORDER BY date)
    ), intervals AS (
      SELECT *,extract(epoch FROM date-previous_date) AS dt FROM points
    ), acceleration AS (
      SELECT *,CASE WHEN dt>0 AND dt<=30 THEN (speed-previous_speed)/3.6/NULLIF(dt,0) END AS a FROM intervals
    ), derivatives AS (
      SELECT *,lag(a) OVER(PARTITION BY drive_id ORDER BY date) AS previous_a FROM acceleration
    ) SELECT drive_id,
      sum(greatest(0,abs(a-previous_a)/NULLIF(dt,0)-.6)*dt) FILTER(WHERE previous_a IS NOT NULL)/sum(dt) FILTER(WHERE previous_a IS NOT NULL) AS jerk,
      sum(CASE WHEN a>2.941995 OR a< -3.4323275 THEN dt ELSE 0 END)/sum(dt) AS harsh,
      sum(greatest(0,(speed+previous_speed)/2.0-130)*dt)/sum(dt) AS overspeed
      FROM derivatives WHERE dt>0 AND dt<=30 GROUP BY drive_id`;
    const statsById=new Map(stats.map(r=>[r.drive_id,r]));
    for (const row of rows) {
      row.source='teslamate';
      row.electricityRatePerKwh = rateById.get(row.id) ?? null;
      row.rateCurrency = row.electricityRatePerKwh == null ? null : this.currency;
      applyDriveEnergy(row, energy.get(row.id));
      Object.assign(row,scoreFromStats(row.efficiencyWhPerKm,row.ratedWhPerKm,statsById.get(row.id)?.jerk ?? null,statsById.get(row.id)?.overspeed ?? null,statsById.get(row.id)?.harsh ?? null));
      row.route = routes.filter(p => p.drive_id===row.id).map(({drive_id, ...point}) => point);
    }
  }
  private chargeSelect() {
    const s = this.sql;
    return s`SELECT cp.id, to_char(cp.start_date, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "_cursorStart", cp.start_date AS start, cp.end_date AS end, a.display_name AS address, g.name AS "placeName",
      cp.charge_energy_added AS "energyAddedKwh", cp.charge_energy_used AS "energyUsedKwh", cp.start_battery_level AS "startBatteryLevel", cp.end_battery_level AS "endBatteryLevel",
      COALESCE(p.latitude, a.latitude) AS latitude, COALESCE(p.longitude, a.longitude) AS longitude,
      COALESCE(cp.duration_min, extract(epoch FROM (COALESCE(cp.end_date, now() AT TIME ZONE 'UTC') - cp.start_date))/60) AS "durationMin",
      stats.max_power AS "maxPowerKw", COALESCE(stats.fast, false) AS "fastCharger", stats.brand AS "fastChargerBrand", cp.cost, ${this.currency}::text AS currency, cp.outside_temp_avg AS "outsideTempAvgC",
      'teslamate'::text AS source, pw.avg_power AS "avgPowerKw", COALESCE(NULLIF(a.city,''), NULLIF(a.neighbourhood,''), NULLIF(a.name,'')) AS city,
      CASE WHEN NULLIF(a.road,'') IS NULL THEN NULL ELSE concat_ws(' ', NULLIF(a.house_number,''), a.road) END AS street, NULL::double precision AS "energyFromGridKwh"
      FROM public.charging_processes cp LEFT JOIN public.addresses a ON a.id = cp.address_id LEFT JOIN public.geofences g ON g.id = cp.geofence_id
      LEFT JOIN public.positions p ON p.id = cp.position_id
      LEFT JOIN LATERAL (SELECT max(charger_power) AS max_power, bool_or(fast_charger_present) AS fast,
        max(fast_charger_brand) FILTER (WHERE fast_charger_present AND NULLIF(fast_charger_brand, '') IS NOT NULL) AS brand FROM public.charges WHERE charging_process_id = cp.id) stats ON true
      -- Energy-weighted mean of held charger power (sum P^2 dt / sum P dt). charger_power is
      -- smallint: square it as double precision, or any session above 181 kW overflows.
      LEFT JOIN LATERAL (SELECT sum(power*power*dt)/NULLIF(sum(power*dt),0) AS avg_power FROM (SELECT charger_power::double precision AS power,
        extract(epoch FROM lead(date) OVER (ORDER BY date, id)-date) AS dt FROM public.charges WHERE charging_process_id = cp.id) held WHERE power>0 AND dt>0) pw ON true`;
  }
  private async chargeCatalog(id: number) {
    if (!this.fleetEnabled) return null;
    try { return await new FleetCharges(this.sql).catalog(id); }
    catch { this.log({event:'fleet_charges_failed',code:'telemetry_query_failed'}); return null; }
  }
  /** TeslaMate identities plus cost/position for telemetry cost and location
   * fallback. An open process (no end_date) is capped at its last recorded
   * sample for grouping and flagged `_open`: never replaced or hidden. */
  private legacyCharges(id: number) {
    return this.sql`SELECT cp.id,cp.start_date AS start,
      COALESCE(cp.end_date,(SELECT max(date) FROM public.charges WHERE charging_process_id=cp.id),cp.start_date) AS end,cp.end_date IS NULL AS "_open",cp.cost,COALESCE(p.latitude,a.latitude) AS latitude,COALESCE(p.longitude,a.longitude) AS longitude,
      to_char(cp.start_date,'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "_cursorStart" FROM public.charging_processes cp
      LEFT JOIN public.positions p ON p.id=cp.position_id LEFT JOIN public.addresses a ON a.id=cp.address_id WHERE cp.car_id=${id}`;
  }
  /** Mirrors mergedDrives: one merged, cursor-ordered list. Each complete
   * overlap group resolves to telemetry or TeslaMate (resolveCharges);
   * TeslaMate stays wherever telemetry lacks coverage, lost data, could not
   * measure energy, or saw no power. Rows keep `_cursorStart` and `_priced`. */
  private async mergedCharges(id: number, q: ListInput, catalog: ChargeCatalog, totalsOnly = false) {
    const legacy=await this.legacyCharges(id),fleet=new FleetCharges(this.sql);
    // A failed telemetry charge keeps its whole group on TeslaMate.
    const row=limited(4,(w: ChargeWindow)=>fleet.row(id,w,catalog.gaps,legacy,this.currency,false,!totalsOnly));
    const cache=new Map<number,Promise<Row | null | typeof failedCharge>>();
    const hydrate=(w: ChargeWindow)=>{if (!cache.has(w.id)) cache.set(w.id,row(w)
      .catch(()=>{this.log({event:'fleet_charge_failed',code:'telemetry_query_failed'});return failedCharge;}));return cache.get(w.id)!;};
    const resolve=chargeGroups(catalog,legacy,hydrate);
    const lone=(r: Row)=>r.id>0 && !catalog.windows.some(w=>+w.start<(r.end ? +new Date(r.end) : Infinity) && +w.end>+new Date(r.start));
    const matches=(r:Row)=>(!q.from || r._cursorStart>=q.from) && (!q.to || r._cursorStart<q.to)
      && (!q.before || r._cursorStart<q.before || (r._cursorStart===q.before && r.id<q.beforeId!));
    const candidates: Row[]=[...legacy.filter(matches),...catalog.windows.filter(matches)];
    candidates.sort((a,b)=>b._cursorStart.localeCompare(a._cursorStart) || b.id-a.id);
    const rows: Row[]=[],alone=new Map<number,boolean>();
    const isLone=(r: Row)=>{let v=alone.get(r.id);if (v===undefined) {v=lone(r);alone.set(r.id,v);}return v;};
    // Each candidate is prefetched once: with an unbounded page (summary,
    // records) re-scanning the rest of the list on every step was quadratic.
    let prefetched=0;
    for (let i=0;i<candidates.length && rows.length<=q.limit;i++) {
      // Prefetch the rest of the page concurrently; the loop consumes in order.
      const ahead=Math.min(candidates.length,i+q.limit+1-rows.length);
      for (let j=Math.max(i,prefetched);j<ahead;j++) if (!isLone(candidates[j]!)) void resolve(candidates[j]!);
      prefetched=Math.max(prefetched,ahead);
      const c=candidates[i]!;
      if (isLone(c)) { if (c._open || !coveredCharge(c,catalog)) rows.push(c); continue; }
      const {shown,replaced}=await resolve(c);
      if (c.id<0) { const row=shown.get(c.id); if (row) rows.push(row); }
      else if (!replaced.has(c.id)) rows.push(c);
    }
    const ids=rows.filter(r=>r.id>0).map(r=>r.id);
    // Totals need only the measured energy and cost of each TeslaMate process.
    const tm=!ids.length ? [] : totalsOnly
      ? await this.sql`SELECT id,charge_energy_added AS "energyAddedKwh",cost FROM public.charging_processes WHERE id=ANY(${ids}::integer[])`
      : await this.sql`${this.chargeSelect()} WHERE cp.id=ANY(${ids}::integer[])`;
    const byId=new Map(tm.map(r=>[r.id,r]));
    return rows.map(r=>r.id>0 ? byId.get(r.id)! : r).filter(Boolean);
  }
  async charges(id: number, q: ListInput) {
    const catalog=await this.chargeCatalog(id);
    if (catalog?.windows.length) return (await this.mergedCharges(id,q,catalog)).map(({_uncertain,_priced,...row})=>row);
    return this.sql`${this.chargeSelect()} WHERE cp.car_id = ${id}
      AND (${q.from}::timestamp IS NULL OR cp.start_date >= ${q.from}::timestamp)
      AND (${q.to}::timestamp IS NULL OR cp.start_date < ${q.to}::timestamp)
      AND (${q.before}::timestamp IS NULL OR (cp.start_date, cp.id::bigint) < (${q.before}::timestamp, ${q.beforeId}::bigint))
      ORDER BY cp.start_date DESC, cp.id DESC LIMIT ${q.limit + 1}`;
  }
  async charge(id: number) {
    if (id<0) {
      const vehicle=telemetryChargeVehicle(id);
      this.visible(vehicle);
      const catalog=await this.chargeCatalog(vehicle),window=catalog?.windows.find(w=>w.id===id);
      if (!window || !catalog) throw missing();
      const fleet=new FleetCharges(this.sql),legacy=await this.legacyCharges(vehicle);
      const target=fleet.row(vehicle,window,catalog.gaps,legacy,this.currency,true);
      // Same group resolution as the list, for the reconciled cost.
      const {shown}=await chargeGroups(catalog,legacy,w=>w.id===id ? target : fleet.row(vehicle,w,catalog.gaps,legacy,this.currency).catch(()=>failedCharge))(window);
      const row=await target;
      if (!row) throw missing();
      const {_cursorStart,_uncertain,_priced,...fields}=row;
      return {...fields,cost:shown.get(id)?.cost ?? null,efficiency:null,telemetry:await this.fleetSession('charge',id,{car_id:vehicle,start:row.start,finish:row.end})} as Row;
    }
    const [summary] = await this.sql`${this.chargeSelect()} WHERE cp.id = ${id} AND (${this.vehicleId}::integer IS NULL OR cp.car_id = ${this.vehicleId}::integer)`;
    if (!summary) throw missing();
    const samples = await this.sql`SELECT date AS t, battery_level AS "batteryLevel", charger_power AS "powerKw", charger_voltage AS voltage, charger_actual_current AS "currentA", rated_battery_range_km AS "ratedRangeKm" FROM public.charges WHERE charging_process_id = ${id} ORDER BY date, id`;
    const { _cursorStart, ...fields } = summary;
    return { ...fields, samples, efficiency: summary.energyUsedKwh > 0 && summary.energyAddedKwh != null ? summary.energyAddedKwh / summary.energyUsedKwh : null,
      ...(this.fleetEnabled ? {telemetry:await this.fleetSession('charge',id)} : {}) };
  }
  private idleCTE(id: number) {
    const s = this.sql;
    return s`WITH rates AS MATERIALIZED (SELECT car.id, ${this.efficiency()} AS value FROM public.cars car WHERE car.id = ${id}),
    activities AS (
      SELECT id::bigint * 2 AS key, start_date AS start, COALESCE(end_date, now() AT TIME ZONE 'UTC') AS finish,
        start_position_id, end_position_id, start_rated_range_km, NULL::integer AS charge_id, end_address_id AS address_id, end_geofence_id AS geofence_id
      FROM public.drives WHERE car_id = ${id}
      UNION ALL SELECT id::bigint * 2 + 1, start_date, COALESCE(end_date, now() AT TIME ZONE 'UTC'),
        position_id, position_id, NULL::numeric, id, address_id, geofence_id FROM public.charging_processes WHERE car_id = ${id}
    ), running AS (
      SELECT *, max(finish) OVER (ORDER BY start, key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end FROM activities
    ), grouped AS (
      SELECT *, sum(CASE WHEN prior_end IS NULL OR start > prior_end THEN 1 ELSE 0 END) OVER (ORDER BY start, key) AS grp FROM running
    ), islands AS (
      SELECT min(start) AS start, max(finish) AS finish,
        (array_agg(key ORDER BY start, key))[1] AS first_key,
        (array_agg(key ORDER BY finish DESC, key DESC))[1] AS id FROM grouped GROUP BY grp
    ), gaps AS (
      -- The gap after the last finished activity runs to now: the car is parked.
      SELECT id, finish AS start, COALESCE(lead(start) OVER (ORDER BY start, id), now() AT TIME ZONE 'UTC') AS finish,
        lead(first_key) OVER (ORDER BY start, id) AS next_key FROM islands
    ), boundaries AS (
      SELECT gap.*, prev.address_id, prev.geofence_id, prev.end_position_id AS location_position_id,
        CASE WHEN prev.charge_id IS NOT NULL THEN last_charge.battery_level ELSE ep.battery_level END AS start_battery,
        CASE WHEN upcoming.charge_id IS NOT NULL THEN first_charge.battery_level ELSE COALESCE(sp.battery_level, live_start.battery_level) END AS end_battery,
        CASE WHEN prev.charge_id IS NOT NULL THEN last_charge.rated_battery_range_km ELSE ep.rated_battery_range_km END AS start_range,
        CASE WHEN upcoming.charge_id IS NOT NULL THEN first_charge.rated_battery_range_km ELSE COALESCE(upcoming.start_rated_range_km, first_poll.rated_battery_range_km) END AS end_range
      FROM gaps gap JOIN activities prev ON prev.key = gap.id LEFT JOIN activities upcoming ON upcoming.key = gap.next_key
      LEFT JOIN public.positions ep ON ep.id = prev.end_position_id AND ep.date BETWEEN gap.start - interval '15 minutes' AND gap.start
      LEFT JOIN public.positions sp ON sp.id = upcoming.start_position_id AND sp.date BETWEEN gap.finish - interval '15 minutes' AND gap.finish + interval '15 minutes'
      LEFT JOIN LATERAL (SELECT battery_level, rated_battery_range_km FROM public.positions
        WHERE upcoming.charge_id IS NULL AND upcoming.start_position_id IS NULL AND drive_id = upcoming.key/2
        AND date BETWEEN gap.finish-interval '15 minutes' AND gap.finish+interval '15 minutes' ORDER BY date,id LIMIT 1) live_start ON true
      LEFT JOIN LATERAL (SELECT rated_battery_range_km FROM public.positions
        WHERE upcoming.charge_id IS NULL AND upcoming.start_rated_range_km IS NULL AND drive_id = upcoming.key/2
        AND ideal_battery_range_km IS NOT NULL AND odometer IS NOT NULL
        AND date BETWEEN gap.finish-interval '15 minutes' AND gap.finish+interval '15 minutes' ORDER BY date,id LIMIT 1) first_poll ON true
      LEFT JOIN LATERAL (SELECT battery_level, rated_battery_range_km FROM public.charges WHERE prev.charge_id IS NOT NULL AND charging_process_id = prev.charge_id
        AND date BETWEEN gap.start - interval '15 minutes' AND gap.start ORDER BY date DESC, id DESC LIMIT 1) last_charge ON true
      LEFT JOIN LATERAL (SELECT battery_level, rated_battery_range_km FROM public.charges WHERE upcoming.charge_id IS NOT NULL AND charging_process_id = upcoming.charge_id
        AND date BETWEEN gap.finish AND gap.finish + interval '15 minutes' ORDER BY date, id LIMIT 1) first_charge ON true
      WHERE gap.finish > gap.start
    ), idles AS (
      SELECT gap.id::float8 AS id, to_char(gap.start, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "_cursorStart", gap.start,
        CASE WHEN gap.next_key IS NULL THEN NULL ELSE gap.finish END AS end, gap.finish AS "_finish", rates.value AS "_kwhPerKm", gap.start_range AS "_startRange",
        a.display_name AS address, geo.name AS "placeName", extract(epoch FROM (gap.finish-gap.start))/60 AS "durationMin",
        COALESCE(NULLIF(a.city,''), NULLIF(a.neighbourhood,''), NULLIF(a.name,'')) AS city,
        CASE WHEN NULLIF(a.road,'') IS NULL THEN NULL ELSE concat_ws(' ', NULLIF(a.house_number,''), a.road) END AS street,
        gap.location_position_id AS "_locationPositionId",
        gap.start_battery AS "startBatteryLevel", gap.end_battery AS "endBatteryLevel",
        CASE WHEN gap.start_range IS NULL OR gap.end_range IS NULL THEN NULL ELSE greatest(gap.start_range-gap.end_range,0) END AS "rangeLostKm",
        CASE WHEN gap.start_range IS NULL OR gap.end_range IS NULL THEN NULL ELSE greatest(gap.start_range-gap.end_range,0)*rates.value END AS "energyLostKwh",
        NULL::float8 AS "sentryMinutes", NULL::float8 AS "climateMinutes", NULL::float8 AS "asleepMinutes"
      FROM boundaries gap CROSS JOIN rates
      LEFT JOIN public.addresses a ON a.id = gap.address_id LEFT JOIN public.geofences geo ON geo.id = gap.geofence_id
    )`;
  }
  async idles(id: number, q: ListInput) {
    const rows = await this.sql`${this.idleCTE(id)} SELECT * FROM idles WHERE "durationMin" > ${q.minMinutes}
      AND (${q.from}::timestamp IS NULL OR start >= ${q.from}::timestamp)
      AND (${q.to}::timestamp IS NULL OR start < ${q.to}::timestamp)
      AND (${q.before}::timestamp IS NULL OR (start, id) < (${q.before}::timestamp, ${q.beforeId}::bigint))
      ORDER BY start DESC, id DESC LIMIT ${q.limit + 1}`;
    // One bounded chronological sweep for the visible page, not a position scan per idle.
    if (!rows.length) return rows;
    const selected = rows.slice(0, q.limit);
    // Hydrate only the visible page. Read the missing endpoints' position window
    // once: per-gap BRIN probes repeatedly recheck the same lossy heap ranges.
    const locations = selected.map(r => ({ id: r.id, start: r._cursorStart, position_id: r._locationPositionId }));
    const coordinates = await this.sql`WITH gaps AS (SELECT * FROM jsonb_to_recordset(${this.sql.json(locations)}) AS g(id float8, start timestamp, position_id integer)),
      anchored AS MATERIALIZED (SELECT g.id, g.start, p.latitude, p.longitude
        FROM gaps g LEFT JOIN public.positions p ON p.id = g.position_id AND p.car_id = ${id}),
      missing AS MATERIALIZED (SELECT id, start FROM anchored WHERE latitude IS NULL),
      candidates AS MATERIALIZED (SELECT p.id, p.date, p.latitude, p.longitude FROM public.positions p WHERE p.car_id = ${id}
        AND p.date >= (SELECT min(start)-interval '15 minutes' FROM missing)
        AND p.date <= (SELECT max(start)+interval '15 minutes' FROM missing)),
      nearest AS (SELECT DISTINCT ON (g.id) g.id, p.latitude, p.longitude FROM missing g JOIN candidates p
        ON p.date BETWEEN g.start-interval '15 minutes' AND g.start+interval '15 minutes'
        ORDER BY g.id, abs(extract(epoch FROM (p.date-g.start))), p.date, p.id)
      SELECT a.id, COALESCE(a.latitude, nearest.latitude) AS latitude, COALESCE(a.longitude, nearest.longitude) AS longitude
      FROM anchored a LEFT JOIN nearest USING (id)`;
    const coordinateById = new Map(coordinates.map(r => [r.id, r]));
    for (const row of rows) {
      const location = coordinateById.get(row.id);
      row.latitude = location?.latitude ?? null; row.longitude = location?.longitude ?? null;
      delete row._locationPositionId;
    }
    const from = new Date(Math.min(...selected.map(r => +r.start))-300000), to = new Date(Math.max(...selected.map(r => +r._finish)));
    const gaps = selected.map(r => ({ id: r.id, start: r._cursorStart, end: new Date(r._finish).toISOString() }));
    const sleep = await this.sql`WITH gaps AS (SELECT * FROM jsonb_to_recordset(${this.sql.json(gaps)}) AS g(id float8, start timestamp, "end" timestamp)),
      coverage AS (SELECT g.id, g.start, g.end, st.state, extract(epoch FROM(least(COALESCE(st.end_date,now() AT TIME ZONE 'UTC'),g.end)-greatest(st.start_date,g.start))) AS seconds
        FROM gaps g LEFT JOIN public.states st ON st.car_id = ${id} AND st.start_date < g.end AND COALESCE(st.end_date,now() AT TIME ZONE 'UTC') > g.start)
      SELECT id, CASE WHEN sum(seconds) >= extract(epoch FROM("end"-start)) THEN COALESCE(sum(seconds) FILTER(WHERE state='asleep'),0)/60 ELSE NULL END AS value
      FROM coverage GROUP BY id,start,"end"`;
    const sleepById = new Map(sleep.map(r => [r.id,r.value]));
    for (const row of selected) row.asleepMinutes = sleepById.get(row.id) ?? null;
    const climate = await this.sql`WITH gaps AS (SELECT *, row_number() OVER (ORDER BY start, id) AS seq FROM jsonb_to_recordset(${this.sql.json(gaps)}) AS g(id float8, start timestamp, "end" timestamp)),
      points AS (SELECT date, is_climate_on, lead(date) OVER (ORDER BY date, id) AS next_date FROM public.positions WHERE car_id = ${id} AND date >= ${from} AND date < ${to}),
      spans AS (SELECT is_climate_on, date AS start, least(COALESCE(next_date, date+interval '5 minutes'), date+interval '5 minutes', ${to}::timestamp) AS finish FROM points WHERE is_climate_on IS NOT NULL),
      events AS (SELECT start AS t, 1 AS gap_delta, 1 AS seq_delta, 0 AS climate_delta, 0 AS known_delta FROM gaps
        UNION ALL SELECT "end", -1, 0, 0, 0 FROM gaps
        UNION ALL SELECT start, 0, 0, CASE WHEN is_climate_on THEN 1 ELSE 0 END, 1 FROM spans WHERE finish > start
        UNION ALL SELECT finish, 0, 0, CASE WHEN is_climate_on THEN -1 ELSE 0 END, -1 FROM spans WHERE finish > start),
      edges AS (SELECT t, sum(gap_delta) AS gd, sum(seq_delta) AS sd, sum(climate_delta) AS cd, sum(known_delta) AS kd FROM events GROUP BY t),
      sweep AS (SELECT t, lead(t) OVER (ORDER BY t) AS next_t, sum(gd) OVER (ORDER BY t) AS active_gap,
        sum(sd) OVER (ORDER BY t) AS seq, sum(cd) OVER (ORDER BY t) AS active_climate, sum(kd) OVER (ORDER BY t) AS active_known FROM edges),
      minutes AS (SELECT seq, COALESCE(sum(extract(epoch FROM(next_t-t))) FILTER(WHERE active_climate>0),0)/60 AS value FROM sweep WHERE active_gap>0 AND active_known>0 GROUP BY seq)
      SELECT gaps.id, minutes.value FROM gaps LEFT JOIN minutes USING(seq)`;
    const byId = new Map(climate.map(r => [r.id, r.value]));
    for (const row of selected) row.climateMinutes = byId.get(row.id) ?? null;
    const live = selected.find(r => r.end == null);
    if (live) await this.closeLiveIdle(id, live);
    for (const row of rows) { delete row._finish; delete row._kwhPerKm; delete row._startRange; }
    return rows;
  }
  /** The ongoing idle ends at the newest battery and range readings each measured after the car parked. */
  private async closeLiveIdle(id: number, row: Row) {
    const after = row._cursorStart as string;
    const [db] = await this.sql`SELECT
      (SELECT battery_level FROM public.positions WHERE car_id = ${id} AND date > ${after}::timestamp AND battery_level IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1) AS battery,
      (SELECT max(date) FROM public.positions WHERE car_id = ${id} AND date > ${after}::timestamp AND battery_level IS NOT NULL) AS battery_at,
      (SELECT rated_battery_range_km FROM public.positions WHERE car_id = ${id} AND date > ${after}::timestamp AND rated_battery_range_km IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1) AS range,
      (SELECT max(date) FROM public.positions WHERE car_id = ${id} AND date > ${after}::timestamp AND rated_battery_range_km IS NOT NULL) AS range_at`;
    let battery = db?.battery ?? null, range = db?.range ?? null;
    if (this.fleetEnabled) {
      try {
        const live = liveValues(await new FleetLive(this.sql).read(id), this.clock());
        // A streamed sample counts only when measured after parking and newer than the logger's.
        const newer = (field: string, value: number | null, than: Date | null) => {
          const at = live?.by.get(field)?.source_ts;
          return value != null && at != null && +new Date(at) > +new Date(after) && (than == null || +new Date(at) >= +new Date(than));
        };
        if (newer('BatteryLevel', live?.values.batteryLevel ?? null, db?.battery_at ?? null)) battery = Math.round(live!.values.batteryLevel!);
        if (newer('RatedRange', live?.values.ratedRangeKm ?? null, db?.range_at ?? null)) range = live!.values.ratedRangeKm;
      } catch { this.log({event:'fleet_live_failed',code:'telemetry_query_failed'}); }
    }
    row.endBatteryLevel = battery;
    const startRange = row._startRange;
    if (startRange != null && range != null) {
      row.rangeLostKm = Math.max(startRange - range, 0);
      row.energyLostKwh = row._kwhPerKm == null ? null : row.rangeLostKm * row._kwhPerKm;
    }
  }
  async summary(id: number, range: 'today' | '7d' | '30d', timeZone = 'UTC') {
    const s = this.sql;
    // Resolve once so reported bounds and both aggregates use the same instant.
    // Use Bun's IANA rules, matching Intl validation and avoiding Postgres
    // abbreviation precedence or an older database's time-zone catalog.
    const period = summaryPeriod(this.clock(), range, timeZone);
    const q: ListInput = {from:timestamp(period.periodStart),to:timestamp(period.periodEnd),before:null,beforeId:null,limit:Number.MAX_SAFE_INTEGER,minMinutes:10};
    // Drive and charge totals are independent: overlap their database waits.
    const [drives, charges] = await Promise.all([this.summaryDrives(id, period, q), this.summaryCharges(id, period, q)]);
    return { range, periodStart: new Date(period.periodStart), periodEnd: new Date(period.periodEnd), timeZone,
      distanceKm: drives.distanceKm, driveCount: drives.driveCount, chargeCount: charges.chargeCount, energyUsedKwh: drives.energyUsedKwh,
      efficiencyWhPerKm: drives.efficiencyWhPerKm, energyAddedKwh: charges.energyAddedKwh, chargeCost: charges.chargeCost, currency: this.currency,
      driveScore: drives.driveScore };
  }
  private async summaryDrives(id: number, period: { periodStart: string; periodEnd: string }, q: ListInput) {
    const catalog=await this.driveCatalog(id);
    if (catalog?.windows.length) {
      const rows=await this.mergedDrives(id,q,catalog,true,false);
      if (rows.some(r=>r.distanceKm == null)) throw new ApiError(409, 'data_unavailable', 'TeslaMate has incomplete drive distance for this summary');
      const energyUsedKwh=rows.length && rows.every(r=>r.energyUsedKwh !== null) ? rows.reduce((sum,r)=>sum+r.energyUsedKwh,0) : null;
      // Efficiency is a ratio: take it over the drives that measured energy,
      // so one unmeasured trip cannot hide the period's figure.
      const measured=rows.filter(r=>r.energyUsedKwh !== null),measuredKm=measured.reduce((sum,r)=>sum+r.distanceKm,0);
      return { distanceKm: rows.reduce((sum,r)=>sum+r.distanceKm,0), driveCount: rows.length, energyUsedKwh,
        efficiencyWhPerKm: measuredKm>0 ? measured.reduce((sum,r)=>sum+r.energyUsedKwh,0)*1000/measuredKm : null,
        // Aggregate full-resolution drive scores, weighted by measured distance.
        driveScore: aggregateDriveScore(rows) };
    }
    const [totals, rows] = await Promise.all([
      this.sql`WITH drives AS (${this.driveSelect()} WHERE d.car_id = ${id} AND d.start_date >= ${period.periodStart}::timestamp AND d.start_date < ${period.periodEnd}::timestamp AND ${this.measurableDrive()})
        SELECT COALESCE(sum("distanceKm"), 0) AS "distanceKm", count(*) FILTER (WHERE "distanceKm" IS NULL)::integer AS "_missingDistance", count(*)::integer AS "driveCount",
        CASE WHEN count(*) FILTER (WHERE "energyUsedKwh" IS NULL) > 0 THEN NULL ELSE sum("energyUsedKwh") END AS "energyUsedKwh",
        sum("energyUsedKwh") * 1000 / NULLIF(sum("distanceKm") FILTER (WHERE "energyUsedKwh" IS NOT NULL), 0) AS "efficiencyWhPerKm" FROM drives`,
      this.sql`${this.driveSelect()} WHERE d.car_id=${id} AND d.start_date>=${period.periodStart}::timestamp AND d.start_date<${period.periodEnd}::timestamp AND ${this.measurableDrive()}`,
    ]);
    const [row] = totals;
    if (row?._missingDistance) throw new ApiError(409, 'data_unavailable', 'TeslaMate has incomplete drive distance for this summary');
    await this.enrichDrives(rows,false);
    return { distanceKm: row!.distanceKm, driveCount: row!.driveCount, energyUsedKwh: row!.energyUsedKwh, efficiencyWhPerKm: row!.efficiencyWhPerKm,
      driveScore: aggregateDriveScore(rows) };
  }
  private async summaryCharges(id: number, period: { periodStart: string; periodEnd: string }, q: ListInput) {
    const catalog=await this.chargeCatalog(id);
    if (catalog?.windows.length) {
      const rows=await this.mergedCharges(id,q,catalog,true);
      const known=(r: Row,key: string)=>r[key] !== null && r[key] !== undefined || (key==='cost' && r._priced);
      const total=(key: string)=>rows.length && rows.every(r=>known(r,key)) ? rows.reduce((sum,r)=>sum+Number(r[key] ?? 0),0) : null;
      return { chargeCount: rows.length, energyAddedKwh: total('energyAddedKwh'), chargeCost: total('cost') };
    }
    const [row] = await this.sql`SELECT count(*)::integer AS "chargeCount",
      CASE WHEN count(*) FILTER (WHERE charge_energy_added IS NULL) > 0 THEN NULL ELSE sum(charge_energy_added) END AS "energyAddedKwh",
      CASE WHEN count(*) FILTER (WHERE cost IS NULL) > 0 THEN NULL ELSE sum(cost) END AS "chargeCost"
      FROM public.charging_processes WHERE car_id = ${id} AND start_date >= ${period.periodStart}::timestamp AND start_date < ${period.periodEnd}::timestamp`;
    return row as { chargeCount: number; energyAddedKwh: number | null; chargeCost: number | null };
  }
  async mileage(id: number, bucket: 'day' | 'week' | 'month') {
    const catalog=await this.driveCatalog(id);
    if (catalog?.windows.length) {
      const drives=await this.mergedDrives(id,{from:null,to:null,before:null,beforeId:null,limit:Number.MAX_SAFE_INTEGER,minMinutes:10},catalog,false);
      const buckets=new Map<string,Row>();
      for (const d of drives) {
        const date=new Date(d.start); date.setUTCHours(0,0,0,0);
        if (bucket==='month') date.setUTCDate(1);
        if (bucket==='week') date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7);
        const key=date.toISOString(),row=buckets.get(key) ?? {start:date,distanceKm:0,driveCount:0,energyUsedKwh:0};
        row.distanceKm+=d.distanceKm; row.driveCount++;
        row.energyUsedKwh=row.energyUsedKwh !== null && d.energyUsedKwh !== null ? row.energyUsedKwh+d.energyUsedKwh : null;
        buckets.set(key,row);
      }
      return [...buckets.values()].sort((a,b)=>+b.start-+a.start);
    }
    const rows = await this.sql`WITH drives AS (${this.driveSelect()} WHERE d.car_id = ${id} AND ${this.measurableDrive()})
      SELECT date_trunc(${bucket}, start) AS start, sum("distanceKm") AS "distanceKm", count(*)::integer AS "driveCount", CASE WHEN count(*) FILTER (WHERE "energyUsedKwh" IS NULL) > 0 THEN NULL ELSE sum("energyUsedKwh") END AS "energyUsedKwh",
      count(*) FILTER (WHERE "distanceKm" IS NULL)::integer AS "_missingDistance"
      FROM drives GROUP BY 1 ORDER BY 1 DESC`;
    if (rows.some(row => row._missingDistance)) throw new ApiError(409, 'data_unavailable', 'TeslaMate has incomplete drive distance for these mileage buckets');
    return rows.map(({ _missingDistance, ...fields }) => fields);
  }
  /** Personal records over every recorded drive and charge (see records.ts).
   * Rows come from the same sources as the lists, without route previews or
   * prices: the merged Fleet Telemetry view when it has windows, else TeslaMate
   * with the list's Fleet energy fallback. A Fleet session still running
   * (`endReason: 'open'`) carries its latest observation as `end`, so it is
   * dropped here, as an open TeslaMate row is. */
  async records(id: number, timeZone = 'UTC') {
    const all: ListInput = {from:null,to:null,before:null,beforeId:null,limit:Number.MAX_SAFE_INTEGER,minMinutes:10};
    const settled = (rows: Row[], windows: { id: number; endReason?: string }[]) => {
      const open = new Set(windows.filter(w => w.endReason === 'open').map(w => w.id));
      return rows.filter(r => !open.has(r.id));
    };
    const drives = async () => {
      const catalog=await this.driveCatalog(id);
      if (catalog?.windows.length) return settled(await this.mergedDrives(id,all,catalog,true,false,true),catalog.windows);
      // Selecting only the measured columns lets PostgreSQL drop the address joins, as in mileage.
      const rows = await this.sql`WITH drives AS (${this.driveSelect()} WHERE d.car_id = ${id} AND d.end_date IS NOT NULL AND ${this.measurableDrive()})
        SELECT id, start, "end", "distanceKm", "durationMin", "energyUsedKwh", "efficiencyWhPerKm" FROM drives`;
      await this.recoverDriveEnergy(rows);
      return rows;
    };
    const charges = async () => {
      const catalog=await this.chargeCatalog(id);
      if (catalog?.windows.length) return settled(await this.mergedCharges(id,all,catalog),catalog.windows);
      // Same energy and maximum power as chargeSelect, without its per-session averages and places.
      return this.sql`SELECT cp.id, cp.start_date AS start, cp.end_date AS end, cp.charge_energy_added AS "energyAddedKwh",
        (SELECT max(charger_power) FROM public.charges WHERE charging_process_id = cp.id) AS "maxPowerKw"
        FROM public.charging_processes cp WHERE cp.car_id = ${id} AND cp.end_date IS NOT NULL`;
    };
    const [driveRows, chargeRows] = await Promise.all([drives(), charges()]);
    return computeRecords(id, timeZone, driveRows, chargeRows);
  }
  async firmware(id: number) {
    return this.sql`SELECT version, end_date AS "installedAt", lag(version) OVER (ORDER BY end_date, id) AS "previousVersion" FROM public.updates
      WHERE car_id = ${id} AND end_date IS NOT NULL AND version IS NOT NULL ORDER BY end_date DESC, id DESC`;
  }
  async places() {
    return this.sql`SELECT id, name, latitude, longitude, radius AS "radiusM", CASE WHEN billing_type = 'per_kwh' THEN cost_per_unit ELSE NULL END AS "costPerKwh" FROM public.geofences ORDER BY name, id`;
  }
  async timeline(id: number, hours: number) {
    const s = this.sql;
    const rows = await s`SELECT 'drive' AS kind, start_date AS start, end_date AS end FROM public.drives WHERE car_id = ${id} AND start_date < now() AT TIME ZONE 'UTC' AND COALESCE(end_date, now() AT TIME ZONE 'UTC') > now() AT TIME ZONE 'UTC' - ${hours} * interval '1 hour'
      UNION ALL SELECT 'charge', start_date, end_date FROM public.charging_processes WHERE car_id = ${id} AND start_date < now() AT TIME ZONE 'UTC' AND COALESCE(end_date, now() AT TIME ZONE 'UTC') > now() AT TIME ZONE 'UTC' - ${hours} * interval '1 hour'
      UNION ALL SELECT CASE WHEN state = 'online' THEN 'idle' ELSE state::text END, start_date, end_date FROM public.states WHERE car_id = ${id} AND start_date < now() AT TIME ZONE 'UTC' AND COALESCE(end_date, now() AT TIME ZONE 'UTC') > now() AT TIME ZONE 'UTC' - ${hours} * interval '1 hour'`;
    // Split on all boundaries, with activity taking priority over logger state. No overlapping segments.
    const end = Date.now(), start = end - hours * 3600000;
    const spans = rows.map(r => ({ kind: r.kind as string, start: Math.max(start, +r.start), end: Math.min(end, r.end ? +r.end : end) })).filter(r => r.end > r.start);
    const edges = [...new Set(spans.flatMap(r => [r.start, r.end]))].sort((a, b) => a-b);
    const result: { kind: string; start: Date; end: Date }[] = [];
    const priority: Record<string, number> = { drive: 5, charge: 4, asleep: 3, offline: 2, idle: 1 };
    for (let i=0; i<edges.length-1; i++) {
      const a = edges[i]!, b = edges[i+1]!;
      const active = spans.filter(r => r.start <= a && r.end >= b).sort((x,y) => priority[y.kind]! - priority[x.kind]!)[0];
      if (!active) continue;
      const last = result.at(-1);
      if (last && last.kind === active.kind && +last.end === a) last.end = new Date(b);
      else result.push({ kind: active.kind, start: new Date(a), end: new Date(b) });
    }
    return result.reverse();
  }
  async battery(id: number) {
    const s = this.sql;
    const [stats] = await s`WITH efficiency AS MATERIALIZED (SELECT ${this.efficiency()} AS kwh_km FROM public.cars car WHERE car.id = ${id}),
      eligible AS MATERIALIZED (SELECT cp.id, cp.end_date, efficiency.kwh_km FROM public.charging_processes cp CROSS JOIN efficiency
        WHERE cp.car_id = ${id} AND cp.end_date IS NOT NULL AND cp.charge_energy_added >= efficiency.kwh_km * 100
        AND EXISTS(SELECT 1 FROM public.charges WHERE charging_process_id = cp.id AND usable_battery_level > 0)),
      last_samples AS (SELECT ch.rated_battery_range_km, ch.usable_battery_level, cp.kwh_km FROM eligible cp
        CROSS JOIN LATERAL (SELECT rated_battery_range_km, usable_battery_level FROM (
          SELECT id, date, rated_battery_range_km, usable_battery_level FROM public.charges WHERE charging_process_id = cp.id AND usable_battery_level > 0 OFFSET 0
        ) samples ORDER BY date DESC, id DESC LIMIT 1) ch),
      recent AS (SELECT * FROM eligible ORDER BY end_date DESC FETCH FIRST 100 ROWS WITH TIES),
      current AS (SELECT ch.rated_battery_range_km * cp.kwh_km * 100 / ch.usable_battery_level AS capacity
        FROM recent cp JOIN public.charges ch ON ch.charging_process_id = cp.id WHERE ch.usable_battery_level > 0 ORDER BY cp.end_date DESC, ch.date DESC, ch.id DESC LIMIT 100),
      observations AS ((SELECT date, rated_battery_range_km, usable_battery_level FROM public.positions WHERE car_id = ${id} AND usable_battery_level > 0 AND rated_battery_range_km IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1)
        UNION ALL (SELECT ch.date, ch.rated_battery_range_km, ch.usable_battery_level FROM public.charges ch JOIN public.charging_processes cp ON cp.id = ch.charging_process_id WHERE cp.car_id = ${id} AND ch.usable_battery_level > 0 AND ch.rated_battery_range_km IS NOT NULL ORDER BY ch.date DESC, ch.id DESC LIMIT 1))
      SELECT (SELECT max(rated_battery_range_km * kwh_km * 100 / usable_battery_level) FROM last_samples) AS "capacityNewKwh",
        (SELECT avg(capacity) FROM current) AS "capacityNowKwh",
        (SELECT rated_battery_range_km * 100 / usable_battery_level FROM observations ORDER BY date DESC LIMIT 1) AS "ratedRangeAt100Km"`;
    const history = await s`WITH efficiency AS MATERIALIZED (SELECT ${this.efficiency()} AS value FROM public.cars car WHERE car.id = ${id}),
      daily AS (SELECT date_trunc('day', ch.date) AS date, sum(ch.rated_battery_range_km) * 100 / NULLIF(sum(ch.usable_battery_level), 0) AS range
        FROM public.charges ch JOIN public.charging_processes cp ON cp.id = ch.charging_process_id
        WHERE cp.car_id = ${id} AND ch.usable_battery_level > 0 AND ch.rated_battery_range_km IS NOT NULL GROUP BY 1)
      SELECT daily.date, daily.range AS "ratedRangeAt100Km", daily.range * efficiency.value AS "capacityKwh" FROM daily CROSS JOIN efficiency ORDER BY 1 DESC`;
    const [drain] = await s`${this.idleCTE(id)} SELECT sum(greatest("startBatteryLevel" - "endBatteryLevel", 0)) / NULLIF(sum("durationMin") / 1440, 0) AS value FROM idles
      WHERE "startBatteryLevel" IS NOT NULL AND "endBatteryLevel" IS NOT NULL AND "durationMin" > 10`;
    return { ...stats, healthPercent: stats?.capacityNewKwh > 0 && stats?.capacityNowKwh != null ? Math.min(100, stats.capacityNowKwh / stats.capacityNewKwh * 100) : null,
      history, avgIdleDrainPctPerDay: drain?.value ?? null };
  }
}
