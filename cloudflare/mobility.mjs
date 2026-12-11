import bikeSources from '../config/bikes.json';
import { bucket, readAsset } from './assets.mjs';

const OBSERVATION_TTL = 120_000;
const SHARE_LIMIT = 4096;
const levels = new Set(['', 'Places assises', 'Debout', 'Complet']);
const maxBikeFeed = 8 * 1024 * 1024;

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

async function limitedText(message, limit) {
  if (Number(message.headers.get('content-length')) > limit) {
    throw failure(413, 'Contenu trop volumineux.');
  }
  const reader = message.body?.getReader();
  if (!reader) throw failure(400, 'Contenu manquant.');
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw failure(413, 'Contenu trop volumineux.');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function checkedObservation(request, env) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw failure(415, 'Un objet JSON est attendu.');
  }
  const body = await limitedText(request, 2048);
  let input;
  try {
    input = JSON.parse(body);
  } catch {
    throw failure(400, 'Observation illisible.');
  }
  if (!input || typeof input.token !== 'string' || !/^[a-f0-9]{32}$/.test(input.token)) {
    throw failure(400, 'Partage invalide.');
  }
  const { token, trip } = input;
  if (input.stop === true) return { token, stop: true };
  const level = input.level ?? '';
  if (typeof trip !== 'string' || !trip || !levels.has(level)) {
    throw failure(400, 'Course ou affluence invalide.');
  }
  let lat = input.lat ?? null;
  let lon = input.lon ?? null;
  if (lat !== null || lon !== null) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !(lat > 42 && lat < 48 && lon > -3 && lon < 4)) {
      throw failure(400, 'Position hors zone.');
    }
    lat = Math.round(lat * 1000) / 1000;
    lon = Math.round(lon * 1000) / 1000;
  } else if (!level) {
    throw failure(400, 'Observation vide.');
  }
  const trips = await readAsset(env, '/gtfs/trip/' + bucket(trip) + '.json');
  const course = trips && Object.hasOwn(trips, trip) ? trips[trip] : null;
  if (!course) throw failure(400, 'Course inconnue.');
  const routes = await readAsset(env, '/gtfs/routes.json');
  const route = routes?.find(r => r.id === course.route);
  if (!route) throw failure(503, 'Le référentiel des lignes est indisponible.');
  return { token, item: { trip, level, lat, lon, line: route.name, network: route.agency, route: route.id } };
}

// One volatile object holds the current point per share. Coordinates and bearer
// tokens never enter durable storage, URLs or logs. An evicted object starts empty.
export class CommunityHub {
  constructor() {
    this.rows = new Map();
    this.timer = null;
  }

  prune() {
    const now = Date.now();
    for (const [key, row] of this.rows) {
      if (row.expires <= now) this.rows.delete(key);
    }
  }

  armExpiry() {
    if (this.timer !== null || this.rows.size === 0) return;
    let first = Infinity;
    for (const row of this.rows.values()) first = Math.min(first, row.expires);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.prune();
      this.armExpiry();
    }, Math.max(1, first - Date.now()));
  }

  async fetch(request) {
    if (request.method === 'GET') {
      this.prune();
      const network = new URL(request.url).searchParams.get('network');
      const items = [];
      for (const { item } of this.rows.values()) {
        if (!network || item.network === network) items.push(item);
      }
      return Response.json({ items });
    }
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const { token, stop, item } = await request.json();
    this.prune();
    if (stop) {
      this.rows.delete(token);
      if (!this.rows.size && this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    } else {
      if (!this.rows.has(token) && this.rows.size >= SHARE_LIMIT) {
        return Response.json({ message: 'Service occupé.' }, { status: 429 });
      }
      const now = Date.now();
      this.rows.set(token, { expires: now + OBSERVATION_TTL, item: { ...item, at: Math.floor(now / 1000) } });
      this.armExpiry();
    }
    return Response.json({});
  }
}

async function community(q, env, request) {
  if (!env.COMMUNITY) throw failure(503, 'Le partage est momentanément indisponible.');
  const hub = env.COMMUNITY.get(env.COMMUNITY.idFromName('regional-observations-v1'));
  const url = new URL('https://observations.internal/');
  let options;
  if (request.method === 'POST') {
    options = { method: 'POST', body: JSON.stringify(await checkedObservation(request, env)) };
  } else {
    url.searchParams.set('network', q.get('network') ?? '');
  }
  const response = await hub.fetch(url.href, options);
  if (!response.ok) throw failure(response.status, 'Le partage est momentanément indisponible.');
  return response.json();
}

function epoch(value) {
  const numeric = typeof value === 'number' ? value :
    typeof value === 'string' ? Date.parse(value) / 1000 : NaN;
  return Number.isFinite(numeric) ? numeric : null;
}

function fresh(stamp, now) {
  return stamp !== null && now - stamp >= -60 && now - stamp <= 300;
}

function flag(value) {
  return value === true || value === 1;
}

// The operator, never a request parameter, chooses the feed addresses.
// Additional HTTPS origins must be explicitly listed on the configured source.
function feedURL(value, source) {
  const base = new URL(source.discovery_url || source.information_url);
  const url = new URL(value, base);
  const allowed = [base.origin, ...(source.feed_origins || [])];
  if (url.protocol !== 'https:' || !allowed.includes(url.origin) || url.username || url.password) {
    throw new Error('Adresse GBFS non reconnue.');
  }
  return url.href;
}

async function feed(url, ttl) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Traverse/0.4 (+https://traverse-naq.netlify.app/)' },
    signal: AbortSignal.timeout(10000),
    redirect: 'manual',
    cf: { cacheEverything: true, cacheTtlByStatus: { '200': ttl, '400-599': 0 } }
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('Flux GBFS indisponible.'), { upstreamStatus: response.status });
  }
  return JSON.parse(await limitedText(response, maxBikeFeed));
}

function nameOfStation(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return 'Station';
  return value.find(entry => entry.language?.startsWith('fr'))?.text || value[0]?.text || 'Station';
}

async function bikeReport(source) {
  const summary = { id: source.id, name: source.name };
  try {
    let infoURL = source.information_url, statusURL = source.status_url;
    if (source.discovery_url) {
      const { data } = await feed(feedURL(source.discovery_url, source), 3600);
      const feeds = (data.feeds ? data : data.fr || data.en || Object.values(data)[0]).feeds;
      infoURL = feeds.find(row => row.name === 'station_information')?.url;
      statusURL = feeds.find(row => row.name === 'station_status')?.url;
    }
    if (!infoURL || !statusURL) throw new Error('Liens GBFS manquants.');
    const [info, status] = await Promise.all([
      feed(feedURL(infoURL, source), 3600), feed(feedURL(statusURL, source), 30)
    ]);
    const now = Date.now() / 1000;
    const updated = epoch(status.last_updated);
    const feedFresh = fresh(updated, now);
    const byStation = new Map(status.data.stations.map(row => [String(row.station_id), row]));
    const stations = [];
    for (const location of info.data.stations) {
      if (location.station_id == null || !Number.isFinite(location.lat) || !Number.isFinite(location.lon)) continue;
      const row = byStation.get(String(location.station_id));
      const timestamp = epoch(row?.last_reported) ?? updated;
      const installed = feedFresh && fresh(timestamp, now) && flag(row?.is_installed);
      const available = installed && flag(row.is_renting);
      const openDocks = installed && flag(row.is_returning);
      stations.push({
        id: source.id + ':' + location.station_id, system: source.name,
        name: nameOfStation(location.name), lat: location.lat, lon: location.lon,
        timestamp, available, bikes: available ? row.num_vehicles_available ?? row.num_bikes_available ?? null : null,
        docks: openDocks ? row.num_docks_available ?? null : null
      });
    }
    return { summary: { ...summary, status: feedFresh ? 'ok' : 'stale' }, stations };
  } catch (error) {
    const reason = error.upstreamStatus ? 'upstream_http_' + error.upstreamStatus
      : error.name === 'TimeoutError' ? 'timeout' : 'unavailable';
    return { summary: { ...summary, status: 'error', reason }, stations: [] };
  }
}

async function bikes(network) {
  const sources = bikeSources.filter(source => !network || source.network_id === network);
  if (!sources.length) {
    return { status: 'not_configured', sources: [], stations: [], message: 'Aucun service vélo connecté pour ce réseau.' };
  }
  const reports = await Promise.all(sources.map(bikeReport));
  const ok = reports.every(report => report.summary.status === 'ok');
  return {
    status: ok ? 'ok' : 'degraded', sources: reports.map(report => report.summary), stations: reports.flatMap(report => report.stations),
    message: ok ? '' : 'Certains services vélo sont indisponibles ou leurs données sont anciennes.'
  };
}

export async function mobility(path, q, env, request) {
  if (path === '/api/community') return community(q, env, request);
  if (path === '/api/bikes') return bikes(q.get('network'));
}
