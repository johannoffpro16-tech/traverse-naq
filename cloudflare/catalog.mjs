import { readAsset, bucket, sha256 } from './assets.mjs';
import { cars17Agency, cars17Positions } from './cars17.mjs';

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

async function required(env, path) {
  const value = await readAsset(env, path);
  if (value === null) throw problem(503, 'Le catalogue régional est indisponible.');
  return value;
}

function normalize(text) {
  return text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replaceAll('ß', 'ss');
}

function decimal(text, message) {
  if (typeof text !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text.trim())) {
    throw problem(400, message);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) throw problem(400, message);
  return value;
}

function bounds(raw) {
  if (!raw) return null;
  const message = 'Zone géographique incorrecte.';
  const coords = raw.split(',').map(part => decimal(part, message));
  const [west, south, east, north] = coords;
  if (coords.length !== 4 || west < -180 || east > 180 || south < -90 || north > 90 || west > east || south > north) {
    throw problem(400, message);
  }
  return coords;
}

function within(stop, box) {
  return !box || (stop.lon >= box[0] && stop.lon <= box[2] && stop.lat >= box[1] && stop.lat <= box[3]);
}

export async function getRoutes(env) {
  return required(env, '/gtfs/routes.json');
}

export async function getStop(id, env) {
  if (!id) throw problem(404, 'Arrêt inconnu.');
  const entries = await readAsset(env, '/gtfs/stop/' + bucket(id) + '.json');
  if (!entries || !Object.hasOwn(entries, id)) throw problem(404, 'Arrêt inconnu.');
  return entries[id];
}

async function assetResponse(env, path) {
  const response = await env.ASSETS.fetch(new URL(path, 'https://assets.internal').href);
  if (!response.ok) throw problem(503, 'Le catalogue régional est indisponible.');
  return response;
}

// Each packed page starts with its row count followed by the byte offsets
// of its UTF-8 JSON rows. Return views of the selected rows, in caller order.
async function recordsAt(env, ordinals) {
  const pageSize = 4000;
  const pages = new Map();
  for (const [index, ordinal] of ordinals.entries()) {
    const page = Math.floor(ordinal / pageSize);
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push([index, ordinal % pageSize]);
  }
  const rows = new Array(ordinals.length);
  await Promise.all(Array.from(pages, async ([page, selection]) => {
    const source = await assetResponse(env, '/gtfs/stop-pack/' + page + '.bin');
    const buffer = await source.arrayBuffer();
    const header = new DataView(buffer);
    const count = header.getUint32(0, true);
    for (const [index, row] of selection) {
      if (row >= count) throw problem(503, 'Index des arrêts incomplet.');
      const from = header.getUint32(4 + row * 4, true);
      const to = header.getUint32(8 + row * 4, true);
      rows[index] = new Uint8Array(buffer, from, to - from);
    }
  }));
  return rows;
}

const utf8 = new TextEncoder();
const jsonHead = utf8.encode('{"items":[');
function stopResponse(rows, truncated, limit) {
  const tail = utf8.encode('],"truncated":' + truncated + ',"limit":' + limit + '}');
  const dataLength = rows.reduce((total, row) => total + row.byteLength, 0);
  const bytes = new Uint8Array(jsonHead.length + dataLength + Math.max(0, rows.length - 1) + tail.length);
  bytes.set(jsonHead);
  let cursor = jsonHead.length;
  for (const [index, row] of rows.entries()) {
    if (index) bytes[cursor++] = 44; // comma
    bytes.set(row, cursor);
    cursor += row.length;
  }
  bytes.set(tail, cursor);
  return new Response(bytes, { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

// Names and coordinates both follow SQLite's ORDER BY name,id. The regional
// search reads only the indexes used by the query and decodes matching pages.
async function searchRegion(env, query, box, limit) {
  const [names, buffer] = await Promise.all([
    query ? required(env, '/gtfs/stop-names.json') : null,
    box ? assetResponse(env, '/gtfs/stop-coordinates.bin').then(r => r.arrayBuffer()) : null,
  ]);
  const coordinates = buffer && new DataView(buffer);
  const count = names?.length ?? buffer.byteLength / 16;
  if (!Number.isInteger(count) || (buffer && buffer.byteLength !== count * 16)) {
    throw problem(503, 'Index des arrêts incomplet.');
  }

  const selected = [];
  let truncated = false;
  for (let i = 0; i < count; ++i) {
    if (names && !names[i].includes(query)) continue;
    if (box) {
      const lat = coordinates.getFloat64(i * 16, true);
      const lon = coordinates.getFloat64(i * 16 + 8, true);
      if (lon < box[0] || lon > box[2] || lat < box[1] || lat > box[3]) continue;
    }
    if (selected.length === limit) {
      truncated = true;
      break;
    }
    selected.push(i);
  }
  return stopResponse(await recordsAt(env, selected), truncated, limit);
}

async function routePath(id) {
  return '/gtfs/route/' + await sha256(id) + '.json';
}

async function searchStops(q, env) {
  const limitText = q.get('limit') ?? '500';
  const limit = Number(limitText);
  if (!/^\d+$/.test(limitText) || !Number.isInteger(limit) || limit < 1 || limit > 1500) {
    throw problem(400, 'La limite doit être comprise entre 1 et 1 500.');
  }
  const box = bounds(q.get('bbox'));
  const routeId = q.get('route');
  const network = q.get('network');
  const query = normalize(q.get('q') || '');
  let candidates;
  if (routeId) {
    const route = await readAsset(env, await routePath(routeId));
    candidates = route && (!network || route.route.agency === network) ? route.stops : [];
  } else if (network) {
    candidates = await readAsset(env, '/gtfs/stops-network/' + await sha256(network) + '.json') || [];
  } else if (box || query) {
    return searchRegion(env, query, box, limit);
  } else {
    candidates = await required(env, '/gtfs/first-stops.json');
  }

  const items = [];
  for (const stop of candidates) {
    if (!within(stop, box) || (query && !stop.search.includes(query))) continue;
    if (items.length === limit) return { items, truncated: true, limit };
    items.push(stop);
  }
  return { items, truncated: false, limit };
}

async function nearby(q, env) {
  const message = 'Coordonnées invalides.';
  const lat = decimal(q.get('lat'), message);
  const lon = decimal(q.get('lon'), message);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw problem(400, message);
  const index = await assetResponse(env, '/gtfs/stop-coordinates.bin');
  const coordinates = new DataView(await index.arrayBuffer());
  const cosLatitude = Math.cos(lat * Math.PI / 180);
  const hits = [];
  for (let offset = 0; offset < coordinates.byteLength; offset += 16) {
    const dLat = coordinates.getFloat64(offset, true) - lat;
    if (Math.abs(dLat) > .015) continue;
    const dLon = coordinates.getFloat64(offset + 8, true) - lon;
    if (Math.abs(dLon) > .024) continue;
    const metres = Math.round(111200 * Math.hypot(dLat, dLon * cosLatitude));
    if (metres <= 1500) hits.push({ ordinal: offset / 16, metres });
  }
  hits.sort((a, b) => a.metres - b.metres || a.ordinal - b.ordinal);
  const nearest = hits.slice(0, 5);
  const rows = await recordsAt(env, nearest.map(hit => hit.ordinal));
  const decoder = new TextDecoder();
  const items = rows.map((row, i) => {
    const { id, name, lat, lon } = JSON.parse(decoder.decode(row));
    return { id, name, lat, lon, metres: nearest[i].metres };
  });
  return { items };
}

export async function catalog(path, q, env) {
  switch (path) {
    case '/api/health':
      return { status: 'ok', data: await required(env, '/gtfs/metadata.json') };
    case '/api/networks': {
      const [items, data] = await Promise.all([required(env, '/gtfs/networks.json'), required(env, '/gtfs/metadata.json')]);
      return { items: cars17Positions(env) ? items.map(n=>n.id===cars17Agency ? {...n,positions_configured:true} : n) : items, data };
    }
    case '/api/routes': {
      const network = q.get('network');
      const query = normalize(q.get('q') || '');
      const routes = await getRoutes(env);
      return { items: routes.filter(row => (!network || row.agency === network)
        && (!query || normalize(row.name + ' ' + row.description).includes(query))) };
    }
    case '/api/route': {
      const source = await env.ASSETS.fetch(new URL(await routePath(q.get('id') || ''), 'https://assets.internal').href);
      if (source.status === 404) throw problem(404, 'Ligne inconnue.');
      if (!source.ok) throw problem(503, 'Le tracé est indisponible.');
      return new Response(source.body, { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    }
    case '/api/stop':
      return getStop(q.get('id'), env);
    case '/api/stops':
      return searchStops(q, env);
    case '/api/nearby':
      return nearby(q, env);
    default:
      return undefined;
  }
}
