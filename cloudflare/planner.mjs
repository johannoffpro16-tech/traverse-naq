import { readAsset, aliasBucket } from './assets.mjs';
import { catalog, getStop } from './catalog.mjs';
import { directJourneys, scheduledDepartures, serviceOrigin, stopSchedule } from './schedules.mjs';
import { enrichDepartures, live } from './live.mjs';

const ENDPOINT = 'https://api.transitous.org/api/v6/plan';
const SOURCE = 'https://transitous.org/sources/';
const PATHS = new Set(['/api/transitous-plan', '/api/bike-plan', '/api/journeys', '/api/address-journeys']);
const asSeconds = text => Date.parse(text) / 1000;
const iso = seconds => new Date(seconds * 1000).toISOString();
const inputError = message => Object.assign(new Error(message), { status: 400 });

function cacheReads(load) {
  const values = new Map();
  return key => {
    if (!values.has(key)) values.set(key, Promise.resolve().then(() => load(key)));
    return values.get(key);
  };
}

function whenRequested(q) {
  const value = q.get('at');
  if (!value) return Math.floor(Date.now() / 1000);
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(value) || !Number.isFinite(asSeconds(value))) {
    throw inputError('Indique une date de départ avec un fuseau horaire.');
  }
  return asSeconds(value);
}

function coordinates(q, side) {
  const rawLat = q.get(side + 'Lat')?.trim(), rawLon = q.get(side + 'Lon')?.trim();
  const lat = Number(rawLat), lon = Number(rawLon);
  if (!rawLat || !rawLon || !Number.isFinite(lat) || lat < 42 || lat > 48 ||
      !Number.isFinite(lon) || lon < -3 || lon > 4) {
    throw inputError('Les deux points doivent se trouver en Nouvelle-Aquitaine.');
  }
  return { lat, lon };
}

async function endpoints(q, env, path) {
  if (path === '/api/address-journeys' || ['fromLat','fromLon','toLat','toLon'].some(key => q.has(key))) {
    return ['from','to'].map(side => coordinates(q, side));
  }
  const ids = ['from','to'].map(side => q.get(side));
  if (ids.some(id => !id)) throw inputError('Sélectionne les deux arrêts.');
  if (ids[0] === ids[1]) throw inputError('Choisis deux arrêts différents.');
  return Promise.all(ids.map(async id => (await getStop(id, env)).stop));
}

// The public MOTIS instance requests a versioned client and contact URL. Only
// a user-initiated plan calls it. Geometries always retain their own precision.
async function motis(points, when, bike, env) {
  const url = new URL(ENDPOINT);
  const position = ({lat, lon}) => lat.toFixed(6) + ',' + lon.toFixed(6);
  url.search = new URLSearchParams({
    fromPlace: position(points[0]), toPlace: position(points[1]), time: iso(when),
    arriveBy: 'false', detailedLegs: 'true', detailedTransfers: 'true',
    joinInterlinedLegs: 'false', realtimeMode: 'OFF', language: 'fr',
    ...(bike ? { preTransitModes: 'BIKE', postTransitModes: 'WALK', maxDirectTime: '0' } : {})
  }).toString();
  const contact = env.TRAVERSE_TRANSITOUS_CONTACT || 'https://traverse-naq.netlify.app/';
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'Traverse/0.4 (' + contact + ')' },
    signal: AbortSignal.timeout(18000)
  });
  if (!response.ok) throw new Error('Transitous ' + response.status);
  const payload = await response.json();
  if (!Array.isArray(payload.itineraries)) throw new Error('Réponse Transitous inexploitable.');
  return payload.itineraries.filter(item => Array.isArray(item.legs)).filter(item =>
    !bike || (item.legs.some(leg => ['BIKE','BICYCLE'].includes(leg.mode)) && item.legs.some(leg => leg.tripId))
  );
}

function distance(place, stop) {
  if (![place?.lat,place?.lon,stop?.lat,stop?.lon].every(Number.isFinite)) return Infinity;
  return 111200 * Math.hypot(place.lat-stop.lat, (place.lon-stop.lon)*Math.cos(place.lat*Math.PI/180));
}

function motisIds(value) {
  if (typeof value !== 'string' || value.length > 1024) return [];
  // Feed tags can contain delimiters, and the same is true of GTFS IDs.
  // Never pick a suffix in isolation: require a regional match at both stops.
  return [value, ...Array.from(value.matchAll(/_/g), m => value.slice(m.index+1))].filter(Boolean);
}

function own(object, key) {
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

function bindings(env) {
  const read = cacheReads(path => readAsset(env, path));
  const stop = cacheReads(id => getStop(id, env).then(result => result.stop).catch(e => {
    if (e.status === 404) return null;
    throw e;
  }));
  const schedule = cacheReads(id => stopSchedule(env,id));
  const sources = async () => (await read('/gtfs/manifest.json'))?.alias_sources || [];
  const resolveStop = cacheReads(async key => {
    const place = JSON.parse(key), ids = motisIds(place.stopId);
    if (!ids.length) return null;
    const matches = new Map();
    const add = async id => {
      const row = await stop(id);
      // The stop ID may appear in multiple feed namespaces. Check position
      // before attaching predictions from a similarly named producer.
      if (row && distance(place, row) < 150) matches.set(id, row);
    };
    // These are also checked literally, so a raw ID with internal underscores
    // remains intact. Aggregate and SNCF endpoints currently use typed IDs.
    const typed = ids.filter(id => /^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:/.test(id));
    // For prefixed IDs only try the literal value and plausible local suffixes.
    for (const id of new Set([ids[0], ...typed.filter(id => !id.startsWith('fr-'))])) await add(id);
    if (matches.size === 1) return [...matches.values()][0];
    if (matches.size > 1) return null;
    for (const source of await sources()) {
      const mapped = (await read('/gtfs/alias/' + source + '/refs.json'))?.stops;
      for (const id of ids) {
        const local = own(mapped, id);
        if (typeof local === 'string') await add(local);
      }
    }
    return matches.size === 1 ? [...matches.values()][0] : null;
  });
  const locate = place => resolveStop(JSON.stringify({ stopId: place?.stopId, lat: place?.lat, lon: place?.lon }));
  const departures = cacheReads(key => {
    const [id,when] = JSON.parse(key);
    return scheduledDepartures(new URLSearchParams({id,at:iso(when)}), env,
      {past:120,horizon:120,limit:Infinity}).then(data => data.items);
  });
  const vehicles = cacheReads(key => {
    const [network,route] = JSON.parse(key);
    return live('/api/live', new URLSearchParams({network,route}),env).then(report => report?.vehicles || []);
  });
  return {read, locate, departures, schedule, vehicles};
}

async function matchLeg(leg, ctx) {
  const start = asSeconds(leg.scheduledStartTime || leg.startTime);
  const end = asSeconds(leg.scheduledEndTime || leg.endTime);
  if (![start,end].every(Number.isFinite)) return null;
  const [from,to] = await Promise.all([ctx.locate(leg.from),ctx.locate(leg.to)]);
  if (!from || !to) return null;
  const [boardings,downstream] = await Promise.all([
    ctx.departures(JSON.stringify([from.id,start])),ctx.schedule(to.id)
  ]);
  if (!downstream) return null;
  const tripIds = new Set(motisIds(leg.tripId));
  const routeIds = new Set(motisIds(leg.routeId));
  const line = String(leg.routeShortName || leg.route?.shortName || '').trim().toLowerCase();
  const possible = boardings.filter(row => tripIds.has(row.trip) || routeIds.has(row.route) ||
    (line && row.line.trim().toLowerCase() === line));
  const matches = [];
  for (const board of possible) {
    const zones = await ctx.read('/gtfs/networks.json');
    const zone = zones.find(agency => agency.id === board.agency)?.timezone;
    if (!zone) continue;
    const origin = serviceOrigin(board.service_date, zone);
    const visits = downstream.filter(tuple => tuple[0] === board.trip);
    for (const tuple of visits) {
      const [, , , seq, departure, , , arrival, dropoff] = tuple;
      if (seq <= board.sequence || String(dropoff) === '1' || (arrival ?? departure) == null) continue;
      const expected = origin + (arrival ?? departure);
      if (expected < board.timestamp || Math.abs(expected-end) > 300) continue;
      const alight = {...board,sequence:seq,stop_id:to.id,timestamp:expected,
        scheduled_at:iso(expected),unique_stop_in_trip:visits.length === 1,
        reservation_required:['2','3'].includes(String(dropoff))};
      matches.push({from,to,board,alight});
    }
  }
  const exact = matches.filter(match => tripIds.has(match.board.trip));
  const candidates = exact.length ? exact : matches;
  return candidates.length === 1 ? candidates[0] : null;
}

async function localPrediction(row, arrival, env, shownTime) {
  const q = new URLSearchParams({id:row.stop_id,network:row.agency});
  const result = await enrichDepartures({status:'ok',items:[{...row}]},q,env,{past:10800,arrival,singleTrip:true});
  const records = (result?.items || []).filter(r => r.trip === row.trip && r.service_date === row.service_date &&
    r.sequence === row.sequence && ['cancelled','skipped','realtime'].includes(r.kind));
  if (records.length !== 1) return null;
  const {kind,time_kind,expected_at,delay_seconds,source_id} = records[0];
  if (kind === 'realtime' && time_kind !== (arrival?'arrival':'departure')) return null;
  // MOTIS and the regional snapshot can differ by seconds. Compare the
  // estimate with the scheduled time actually displayed in this itinerary.
  const shift = Math.round(asSeconds(expected_at)-asSeconds(shownTime));
  return {kind,time_kind,expected_at,source_id,
    delay_seconds:kind==='realtime' && Number.isFinite(shift) ? shift : delay_seconds};
}

async function gpsFor(row, ctx) {
  const vehicles = await ctx.vehicles(JSON.stringify([row.agency,row.route]));
  const matches = [];
  for (const v of vehicles) {
    if (v.route !== row.route || v.network !== row.agency || !v.trip_id ||
        !(Date.now()/1000-v.timestamp <= 120 && Date.now()/1000-v.timestamp >= -60)) continue;
    const source = v.id?.split(':')[0];
    let confirmed = row.trip === v.trip_id;
    if (!confirmed && /^[a-z0-9-]+$/.test(source || '')) {
      const reverse = await ctx.read('/gtfs/alias/'+source+'/reverse/'+aliasBucket(row.trip)+'.json');
      if (own(reverse,row.trip)?.includes(v.trip_id)) {
        const file = await ctx.read('/gtfs/alias/'+source+'/'+aliasBucket(v.trip_id)+'.json');
        const local = own(file?.trips,v.trip_id);
        confirmed = local?.length === 1 && local[0] === row.trip;
      }
    }
    if (confirmed) matches.push(v);
  }
  if (matches.length !== 1) return null;
  const {lat,lon,bearing,speed,timestamp,line,network} = matches[0];
  return {lat,lon,bearing,speed,timestamp,line,network};
}

function connectionWarnings(legs) {
  const warnings = [];
  let previous = -1;
  for (const [i, leg] of legs.entries()) {
    if (!leg.tripId) continue;
    if (previous !== -1) {
      const arrival = legs[previous].traverseRealtime?.to;
      const departure = leg.traverseRealtime?.from;
      const walking = legs.slice(previous+1, i).reduce((s,l) => s+Math.max(0,Number(l.duration)||0),0);
      if (arrival?.kind === 'realtime' && departure?.kind === 'realtime' &&
          asSeconds(arrival.expected_at)+walking > asSeconds(departure.expected_at)) {
        warnings.push({type:'missed_connection',after_leg:previous,before_leg:i});
      }
    }
    previous=i;
  }
  return warnings;
}

function toLegacy(itinerary, local, points, address) {
  const legs=itinerary.legs.filter(l => l.tripId), matches=legs.map(leg => local.get(leg));
  if (!matches.length || matches.length > 2 || matches.some(m => !m)) return null;
  const first=matches[0], last=matches[matches.length-1];
  if ((!address && (first.from.id!==points[0].id || last.to.id!==points[1].id)) ||
      (address && (distance(points[0],first.from)>1500 || distance(points[1],last.to)>1500))) return null;
  const seconds=matches.length===2 ? Math.max(180,itinerary.legs
    .slice(itinerary.legs.indexOf(legs[0])+1,itinerary.legs.indexOf(legs[1]))
    .reduce((sum,leg) => sum+(leg.duration||0),0)) : 0;
  if (matches.length===2 && first.alight.timestamp+seconds>last.board.timestamp) return null;
  return {
    legs:matches.map(m => ({...m.board,arrival:m.alight.scheduled_at,
      reservation_required:m.board.reservation_required||m.alight.reservation_required})),
    change:matches.length===2 ? {id:first.to.id,name:first.to.name,board:last.from.id,board_name:last.from.name,seconds} : null,
    ...(address ? {origin_walk:{name:first.from.name,metres:Math.round(distance(points[0],first.from))},
      destination_walk:{name:last.to.name,metres:Math.round(distance(points[1],last.to))}} : {})
  };
}

function rankLegacy(options, limit) {
  const unique = new Map();
  options.sort((a,b) => Date.parse(a.legs.at(-1).arrival)-Date.parse(b.legs.at(-1).arrival)
    || a.legs.length-b.legs.length
    || ((a.origin_walk?.metres || 0)+(a.destination_walk?.metres || 0))
       - ((b.origin_walk?.metres || 0)+(b.destination_walk?.metres || 0)));
  for (const option of options) {
    const key = JSON.stringify(option.legs.map(leg => [leg.trip,leg.service_date]));
    if (!unique.has(key)) unique.set(key,option);
  }
  return [...unique.values()].slice(0,limit);
}

async function directOptions(points, when, address, env) {
  if (!address) return directJourneys(points,when,env);
  const nearest = await Promise.all(points.map(async ({lat,lon}) => {
    const q = new URLSearchParams({lat,lon});
    const result = await catalog('/api/nearby',q,env);
    return result.items.slice(0,3);
  }));
  const options = [];
  for (const from of nearest[0]) {
    for (const to of nearest[1]) {
      if (from.id === to.id) continue;
      for (const option of await directJourneys([from,to],when,env)) {
        options.push({...option,origin_walk:{name:from.name,metres:from.metres},
          destination_walk:{name:to.name,metres:to.metres}});
      }
    }
  }
  return rankLegacy(options,8);
}

export async function planner(path, q, env) {
  if (!PATHS.has(path)) return undefined;
  const when=whenRequested(q), bike=path==='/api/bike-plan';
  const address=path==='/api/address-journeys', legacy=address || path==='/api/journeys';
  const points=await endpoints(q,env,path);
  const info={provider:'Transitous',sources_url:SOURCE,realtime_mode:'OFF'};
  const deadline=Date.now()+22000;
  let items;
  try {
    items=await motis(points,when,bike,env);
  } catch {
    const fallback=legacy ? await directOptions(points,when,address,env) : [];
    return {...info,status:fallback.length?'partial':'unavailable',items:fallback,message:fallback.length
      ? 'Trajets directs régionaux disponibles. Le calcul des correspondances est temporairement indisponible.'
      : 'Le calculateur Transitous est momentanément indisponible.'};
  }
  const ctx=bindings(env), local=new Map(), reports=new Map();
  for (const itinerary of items) {
    for (const leg of itinerary.legs) {
      if (bike) {
        if (leg.mode==='BIKE') leg.mode='BICYCLE';
        leg.route={...leg.route,shortName:leg.routeShortName || leg.route?.shortName,color:leg.routeColor || leg.route?.color};
        if (leg.legGeometry) leg.legGeometry.precision ??= 6;
      }
      if (!leg.tripId) continue;
      const key=JSON.stringify([leg.tripId,leg.from?.stopId,leg.to?.stopId,leg.startTime,leg.endTime]);
      if (!reports.has(key)) {
        const annotation={match_status:'unmatched'};
        let match;
        const age=asSeconds(leg.startTime)-Date.now()/1000;
        if ((legacy || (age>=-10800 && age<=21600)) && Date.now()<deadline) {
          try {
            match=await matchLeg(leg,ctx);
            if (match) {
              annotation.match_status='matched';
              if (!legacy && deadline>Date.now()) {
                // The web client cancels after 25 seconds. Return its scheduled
                // itinerary even when a regional provider is slow.
                const available = {};
                const jobs = [
                  ['from',localPrediction(match.board,false,env,leg.startTime)],
                  ['to',localPrediction(match.alight,true,env,leg.endTime)],
                  ['vehicle',gpsFor(match.board,ctx)]
                ];
                const settled = Promise.allSettled(jobs.map(async ([name,job]) => {
                  const value = await job;
                  if (value) available[name] = value;
                }));
                let timer;
                await Promise.race([settled,new Promise(resolve => {
                  timer=setTimeout(resolve,Math.min(4500,Math.max(1,deadline-Date.now())));
                })]);
                clearTimeout(timer);
                Object.assign(annotation,available);
              }
            }
          } catch { /* Optional local enrichment must preserve the MOTIS itinerary. */ }
        }
        reports.set(key,{match,annotation});
      }
      const {match,annotation}=reports.get(key);
      leg.traverseRealtime=annotation;
      local.set(leg,match);
    }
    itinerary.traverseRealtimeWarnings=connectionWarnings(itinerary.legs);
  }
  if (legacy) {
    const options=items.map(i=>toLegacy(i,local,points,address)).filter(Boolean);
    options.push(...await directOptions(points,when,address,env));
    items=rankLegacy(options,address ? 8 : 12);
  }
  const empty=bike?'Aucun itinéraire vélo et transports trouvé.':'Aucun itinéraire trouvé.';
  return {...info,items,message:items.length ? null : empty};
}
