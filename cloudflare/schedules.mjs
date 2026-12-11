import { assetJSON, bucket } from "./assets.mjs";

const DAY = 86_400;
const HOUR = 3_600;
const formatters = new Map();
const indexes = new WeakMap();

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function utcOffset(seconds, zone) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    // The local clock is unique for each instant, even during the autumn overlap.
    formatter = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
    formatters.set(zone, formatter);
  }
  const value = formatter.formatToParts(new Date(seconds * 1000))
    .find(part => part.type === "timeZoneName").value;
  if (value === "GMT" || value === "UTC") return 0;
  const match = /^GMT([+-])(\d\d):(\d\d)$/.exec(value);
  if (!match) throw problem(503, "Fuseau horaire des horaires indisponible.");
  return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * HOUR + Number(match[3]) * 60);
}

function civilDay(seconds, zone) {
  return Math.floor((seconds + utcOffset(seconds, zone)) / DAY);
}

function dayKey(day) {
  return new Date(day * DAY * 1000).toISOString().slice(0, 10).replace(/-/g, "");
}

function startOfServiceDay(day, zone) {
  // GTFS counts elapsed seconds from local noon minus 12 hours. Using midnight
  // instead would shift all trips by one hour on a clock-change day.
  const utcNoon = day * DAY + 12 * HOUR;
  const noonGuess = utcNoon - utcOffset(utcNoon, zone);
  return day * DAY - utcOffset(noonGuess, zone);
}

export function serviceOrigin(date, zone = "Europe/Paris") {
  if (!/^\d{8}$/.test(date)) throw problem(400, "Date de service invalide.");
  const day = Date.parse(date.slice(0, 4) + "-" + date.slice(4, 6) + "-" + date.slice(6) + "T00:00:00Z") / (DAY * 1000);
  if (!Number.isFinite(day) || dayKey(day) !== date) throw problem(400, "Date de service invalide.");
  return startOfServiceDay(day, zone);
}

export async function stopSchedule(env, stop) {
  const block = await assetJSON(env, "/gtfs/schedule/" + bucket(stop) + ".json", { optional: true });
  return block && Object.hasOwn(block, stop) ? block[stop] : null;
}

function requestTime(at) {
  if (!at) return Date.now() / 1000;
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(at)) throw problem(400, "Date sans fuseau horaire.");
  const seconds = Date.parse(at) / 1000;
  if (!Number.isFinite(seconds)) throw problem(400, "Date invalide.");
  return seconds;
}

function serviceDays(zone, start, end, maximumTime, manifest) {
  const days = [];
  const first = civilDay(start - maximumTime, zone) - 1;
  const last = civilDay(end, zone) + 1;
  for (let day = first; day <= last; day++) {
    const key = dayKey(day);
    if (key < manifest.min_day || key > manifest.max_day) continue;
    const origin = startOfServiceDay(day, zone);
    if (origin <= end && origin + maximumTime >= start) days.push({ key, origin });
  }
  return days;
}

async function timetableIndex(env) {
  const cached = indexes.get(env.ASSETS);
  if (cached) return cached;
  const [meta, routes, agencies, manifest] = await Promise.all([
    assetJSON(env, "/gtfs/metadata.json"),
    assetJSON(env, "/gtfs/routes.json"),
    assetJSON(env, "/gtfs/networks.json"),
    assetJSON(env, "/gtfs/manifest.json")
  ]);
  const index = {
    meta, manifest,
    routeById: new Map(routes.map(route => [route.id, route])),
    zones: new Map(agencies.map(agency => [agency.id, agency.timezone])),
    activeByDay: new Map()
  };
  // The GTFS snapshot and Worker are published together. Only cache resolved
  // data so a failed read or concurrent request cannot poison later requests.
  indexes.set(env.ASSETS, index);
  return index;
}

async function activeServices(index, env, key) {
  const cached = index.activeByDay.get(key);
  if (cached) return cached;
  const ids = await assetJSON(env, "/gtfs/days/" + key + ".json");
  const active = new Set(ids);
  if (index.activeByDay.size >= 16) index.activeByDay.delete(index.activeByDay.keys().next().value);
  index.activeByDay.set(key, active);
  return active;
}

// Caller may request a longer window to match delayed runs before truncation.
export async function scheduledDepartures(q, env, { past = 0, horizon = DAY, limit = 20 } = {}) {
  const stop = q.get("id");
  if (!stop) throw problem(400, "Identifiant d’arrêt requis.");
  const now = requestTime(q.get("at"));
  const start = now - past;
  const end = now + horizon;
  const [rows, index] = await Promise.all([
    stopSchedule(env, stop), timetableIndex(env)
  ]);
  if (rows === null) throw problem(404, "Arrêt inconnu.");
  const { meta, manifest, routeById, zones } = index;
  if (!meta.schedules) return {
    status: "not_installed", items: [], message: "Horaires non installés."
  };

  const network = q.get("network");
  const byZone = new Map();
  const visits = new Map();
  for (const row of rows) {
    const [trip, , routeId, , , , pickup, , , last] = row;
    visits.set(trip, (visits.get(trip) || 0) + 1);
    const route = routeById.get(routeId);
    if (!route) throw problem(503, "Ligne absente de l’instantané régional.");
    if (String(pickup) === "1" || last || (network && route.agency !== network)) continue;
    const zone = zones.get(route.agency);
    if (!zone) throw problem(503, "Fuseau horaire de la ligne absent.");
    if (!byZone.has(zone)) byZone.set(zone, []);
    byZone.get(zone).push(row);
  }

  const items = [];
  const dayReads = new Map();
  async function collect(day, subset) {
    if (!dayReads.has(day.key)) {
      dayReads.set(day.key, activeServices(index, env, day.key));
    }
    const active = await dayReads.get(day.key);
    for (const row of subset) {
      const [trip, service, routeId, sequence, departure, destination, pickup] = row;
      const timestamp = day.origin + departure;
      if (departure == null || timestamp < start || timestamp > end || !active.has(service)) continue;
      const route = routeById.get(routeId);
      items.push({
        trip, service_date: day.key, sequence, agency: route.agency, route: routeId,
        line: route.name, color: route.color, stop_id: stop, unique_stop_in_trip: visits.get(trip) === 1,
        destination: destination || "Destination non renseignée",
        scheduled_at: new Date(timestamp * 1000).toISOString(), timestamp, kind: "scheduled",
        reservation_required: ["2", "3"].includes(String(pickup))
      });
    }
  }

  const requests = [];
  for (const [zone, subset] of byZone) {
    for (const day of serviceDays(zone, start, end, meta.max_seconds, manifest)) {
      requests.push(collect(day, subset));
    }
  }
  await Promise.all(requests);
  items.sort((a, b) => a.timestamp - b.timestamp || a.trip.localeCompare(b.trip) || a.sequence - b.sequence);
  return {
    status: items.length ? "ok" : "no_departures",
    items: items.slice(0, limit),
    message: items.length ? "Horaires théoriques sur les prochaines 24 h."
      : "Aucun départ théorique trouvé dans les prochaines 24 h."
  };
}

export async function directJourneys(points, when, env) {
  const [origin, destination] = points;
  if (!origin?.id || !destination?.id) return [];
  if (origin.id === destination.id) throw problem(400, "Choisissez deux arrêts différents.");
  const params = new URLSearchParams({ id: origin.id, at: new Date(when * 1000).toISOString() });
  const [boardings, rows, { zones }] = await Promise.all([
    scheduledDepartures(params, env, { limit: Infinity }),
    stopSchedule(env, destination.id),
    timetableIndex(env)
  ]);
  if (rows === null) throw problem(404, "Arrêt de destination inconnu.");
  const arrivals = new Map();
  for (const [trip, , , sequence, departure, , , arrival, dropoff] of rows) {
    const seconds = arrival ?? departure;
    if (seconds == null || String(dropoff) === "1") continue;
    if (!arrivals.has(trip)) arrivals.set(trip, []);
    arrivals.get(trip).push({ sequence, seconds, reservation: ["2", "3"].includes(String(dropoff)) });
  }
  for (const times of arrivals.values()) times.sort((a, b) => a.sequence - b.sequence);
  const dayOrigins = new Map();
  const options = [];
  for (const leg of boardings.items) {
    const stops = arrivals.get(leg.trip);
    if (!stops) continue;
    const zone = zones.get(leg.agency);
    const key = zone + "/" + leg.service_date;
    if (!dayOrigins.has(key)) dayOrigins.set(key, serviceOrigin(leg.service_date, zone));
    const serviceStart = dayOrigins.get(key);
    const alight = stops.find(stop => stop.sequence > leg.sequence && serviceStart + stop.seconds >= leg.timestamp);
    if (!alight) continue;
    const arrival = new Date((serviceStart + alight.seconds) * 1000).toISOString();
    options.push({ legs: [{ ...leg, arrival, reservation_required: leg.reservation_required || alight.reservation }], change: null });
    if (options.length === 12) break;
  }
  return options;
}
