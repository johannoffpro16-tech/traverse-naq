import { catalog } from './catalog.mjs';
import { scheduledDepartures } from './schedules.mjs';
import { enrichDepartures, live } from './live.mjs';
import { planner } from './planner.mjs';
import { mobility } from './mobility.mjs';
export { CommunityHub } from './mobility.mjs';
export { UpstreamQuota } from './live-siri.mjs';

const publicCache = new Set(['/api/health', '/api/networks', '/api/routes', '/api/route', '/api/stop']);
const corsHeaders = {
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '600'
};

function permittedOrigin(origin, env, requestUrl) {
  if (!origin) return false;
  if (origin === new URL(requestUrl).origin) return true;
  if ((env.TRAVERSE_ORIGIN || '').split(',').some(value => value.trim() === origin)) return true;
  return /^https:\/\/[a-z0-9-]+--traverse-naq\.netlify\.app$/.test(origin);
}

async function route(request, path, q, env) {
  if (q.size > 25 || [...q.values()].some(value => value.length > 2000)) {
    return Response.json({ message: 'Requête trop longue.' }, { status: 400 });
  }
  if (path === '/api/departures') {
    if (q.get('at')) return scheduledDepartures(q, env);
    const scheduled = await scheduledDepartures(q, env, { past: 10800, limit: Infinity });
    return enrichDepartures(scheduled, q, env);
  }
  for (const handle of [catalog, mobility, live, planner]) {
    const result = await handle(path, q, env, request);
    if (result !== undefined) return result;
  }
  return Response.json({ message: 'Ressource inconnue.' }, { status: 404 });
}

export default {
  async fetch(request, bindings) {
    const env = Object.create(bindings);
    const { pathname, searchParams } = new URL(request.url);
    const origin = request.headers.get('Origin');
    const allowed = permittedOrigin(origin, env, request.url);
    let response;
    try {
      if (request.method === 'OPTIONS') {
        response = new Response(null, { status: allowed ? 204 : 403, headers: allowed ? corsHeaders : {} });
      } else if (request.method === 'POST' && pathname === '/api/community' && !allowed) {
        response = Response.json({ message: 'Origine refusée.' }, { status: 403 });
      } else if (!['GET', 'HEAD'].includes(request.method) && !(request.method === 'POST' && pathname === '/api/community')) {
        response = Response.json({ message: 'Méthode refusée.' }, { status: 405 });
      } else {
        const data = await route(request, pathname, searchParams, env);
        response = data instanceof Response ? data : Response.json(data);
      }
    } catch (error) {
      const expected = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599;
      if (!expected) console.error('Erreur API Traverse', pathname, error?.name);
      response = Response.json({ message: expected ? error.message : 'Service temporairement indisponible.' },
        { status: expected ? error.status : 503 });
    }
    const headers = new Headers(response.headers);
    headers.set('Vary', 'Origin');
    headers.set('Cache-Control', response.ok && publicCache.has(pathname) ? 'public, max-age=60' : 'no-store');
    headers.set('X-Content-Type-Options', 'nosniff');
    if (allowed) headers.set('Access-Control-Allow-Origin', origin);
    return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers });
  }
};
