import { aliasBucket as bucket, readAsset } from './assets.mjs'
import GTFS from 'gtfs-realtime-bindings'
import protobuf from 'protobufjs/minimal.js'
import { bytes, fresh, memo, sourceError } from './live-fetch.mjs'

const present = (object, key) => object && Object.hasOwn(object, key)
const num = (object, key) => present(object, key) ? Number(object[key]) : null
const text = (object, key) => present(object, key) ? object[key] : null
const iso = seconds => new Date(seconds * 1000).toISOString()
const dayFormat = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' })
const localDay = seconds => dayFormat.format(seconds * 1000).replaceAll('-', '')

export async function gtfsFeed(url, age, now) {
  // Keep the wire payload rather than millions of decoded fields in the isolate.
  // FeedEntity views share the original buffer and are decoded one at a time.
  const snapshot = await memo(url, 20, async () => {
    const reader = protobuf.Reader.create(await bytes(url, 20, 8 * 1024 * 1024))
    const records = []
    let header
    while (reader.pos < reader.len) {
      const tag = reader.uint32()
      if (tag === 10) header = GTFS.transit_realtime.FeedHeader.decode(reader.bytes())
      else if (tag === 18) records.push(reader.bytes())
      else reader.skipType(tag & 7, 0, tag >>> 3)
    }
    if (!header) throw sourceError('invalid_response')
    if (header.incrementality === 1) throw sourceError('unsupported')
    return { stamp: num(header,'timestamp'), records }
  })
  if (!fresh(snapshot.stamp, now, age)) throw sourceError('stale')
  function* entities() {
    for (const record of snapshot.records) {
      const entity = GTFS.transit_realtime.FeedEntity.decode(record)
      if (!entity.isDeleted) yield entity
    }
  }
  return { stamp: snapshot.stamp, entities: entities() }
}

export async function gtfsVehicles(source, routes, now, routeFilter) {
  const feed = await gtfsFeed(source.vehicles_url, 120, now)
  const vehicles = []
  for (const entity of feed.entities) {
    const v = entity.vehicle
    if (!v?.position) continue
    const lat = num(v.position, 'latitude')
    const lon = num(v.position, 'longitude')
    const stamp = num(v, 'timestamp') ?? (source.require_vehicle_timestamp ? null : feed.stamp)
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !fresh(stamp, now, 120)) continue
    const rawRoute = v.trip?.routeId
    const mapped = present(source.route_map,rawRoute) ? source.route_map[rawRoute] : ((source.route_prefix || '') + (rawRoute || ''))
    const candidate = routes.get(mapped)
    const route = candidate?.agency === source.network_id ? candidate : null
    if (routeFilter && routeFilter !== route?.id) continue
    const label = text(v.vehicle, 'label')
    vehicles.push({
      id: source.id + ':' + (v.vehicle?.id || entity.id), network: source.network_id,
      vehicle_label: source.vehicle_label_is_destination ? null : label,
      destination: source.vehicle_label_is_destination ? label : null, registration: text(v.vehicle, 'licensePlate'),
      trip_id: text(v.trip, 'tripId'), stop_id: text(v, 'stopId'), stop_sequence: num(v, 'currentStopSequence'),
      stop_status: ['INCOMING_AT', 'STOPPED_AT', 'IN_TRANSIT_TO'][num(v, 'currentStatus')] ?? null,
      route: route?.id ?? null, line: route?.name || (present(source.line_labels,rawRoute) ? source.line_labels[rawRoute] : '?'), color: route?.color || '64748B', mode: route?.mode ?? null,
      ...(source.position_source && {position_source:source.position_source}),
      lat, lon, timestamp: stamp, bearing: num(v.position, 'bearing'), speed: num(v.position, 'speed'),
    })
  }
  return { vehicles, timestamp: feed.stamp }
}
function translated(field) {
  const all = field?.translation ?? []
  return (all.find(t => t.language?.startsWith('fr')) || all[0])?.text || ''
}
export async function gtfsAlerts(source, now) {
  const feed = await gtfsFeed(source.alerts_url, 300, now)
  const items = []
  for (const e of feed.entities) {
    const a = e.alert
    if (!a) continue
    if (a.activePeriod.length && !a.activePeriod.some(period => (num(period, 'start') ?? 0) <= now && now < (num(period, 'end') ?? Infinity))) continue
    items.push({ id: source.id + ':' + e.id, network: source.network_id, title: translated(a.headerText), description: translated(a.descriptionText) })
  }
  return { items, timestamp: feed.stamp }
}

function forecast(update, row, refs, stopId, arrival) {
  if ([3, 7].includes(update.trip.scheduleRelationship)) return { kind: 'cancelled', expected_at: null, delay_seconds: null }
  if (update.trip.scheduleRelationship !== 0) return null
  let delay = num(update, 'delay')
  for (const call of update.stopTimeUpdate) {
    const seq = num(call, 'stopSequence')
    const mapped = refs ? refs.stops?.[call.stopId] : call.stopId
    const exact = seq === row.sequence || (seq === null && mapped === stopId && row.unique_stop_in_trip)
    if (seq === null && !exact) continue
    if (seq !== null && seq > row.sequence) break
    if (exact && call.stopId && mapped !== stopId) return null
    if (call.scheduleRelationship === 2) {
      if (exact) return null
      delay = null
      continue
    }
    if (exact && call.scheduleRelationship === 1) return { kind: 'skipped', expected_at: null, delay_seconds: null }
    const event = arrival && exact ? call.arrival : call.departure ?? call.arrival
    if (!event) continue
    delay = num(event, 'delay')
    if (exact) {
      const explicit = num(event, 'time')
      const when = explicit > 0 ? explicit : delay !== null ? row.timestamp + delay : null
      if (when !== null) return { kind: 'realtime', timestamp: when, expected_at: iso(when), delay_seconds: call.departure || delay !== null ? when - row.timestamp : null, time_kind: !arrival && call.departure ? 'departure' : 'arrival', uncertainty: num(event, 'uncertainty') }
    }
  }
  if (delay === null || arrival) return null
  const when = row.timestamp + delay
  return { kind: 'realtime', timestamp: when, expected_at: iso(when), delay_seconds: delay, time_kind: 'departure', propagated: true }
}

function alias(env, path) {
  return readAsset(env, '/gtfs/alias/' + path + '.json')
}
// A new producer trip may precede the regional GTFS snapshot. Show its explicit stop event
// only after matching the platform and route, keeping its scheduled time unknown if absent.
async function additionalCalls(updates, refs, rows, env, source, stop, now, routes, seen, feedStamp) {
  const calls = []
  for (const [raw, list] of updates) {
    for (const update of list) {
      if (update.trip.scheduleRelationship !== 0 || !fresh(num(update,'timestamp') || feedStamp,now,180)) continue
      for (const call of update.stopTimeUpdate) {
        const mapped = refs ? refs.stops?.[call.stopId] : call.stopId
        if (!call.stopId || mapped !== stop || call.scheduleRelationship !== 0) continue
        const event = call.departure ?? call.arrival
        const time = num(event,'time')
        if (!Number.isFinite(time) || time < now || time > now+86400) continue
        if (!seen.has(raw+'|'+time)) calls.push({raw,update,call,event,time})
      }
    }
  }
  const lookup = new Map()
  if (refs) await Promise.all([...new Set(calls.map(c=>bucket(c.raw)))].map(async b=>{
    lookup.set(b, await alias(env,source.id+'/'+b))
  }))
  const appended = new Set()
  let matched = 0
  for (const {raw,update,call,event,time} of calls) {
    const journey = lookup.get(bucket(raw))?.journeys?.[raw]
    const rid = refs ? (refs.routes?.[update.trip.routeId] || journey?.route) : update.trip.routeId
    const route = routes.get(rid)
    if (!route || !(source.network_ids || [source.network_id]).includes(route.agency)) continue
    const delay = num(event,'delay')
    const aimed = delay !== null ? time-delay : null
    const day = update.trip.startDate || localDay(time)
    const normalized = (source.trip_prefix || '')+raw
    const sequence = num(call,'stopSequence')
    if(rows.some(r=>r.kind!=='scheduled' && r.agency===route.agency && r.route===rid && r.service_date===day && (r.trip===normalized || (r.timestamp===time && r.sequence===sequence))))continue
    const uniqueKey = [raw,day,sequence,time].join('|')
    if (appended.has(uniqueKey)) continue
    appended.add(uniqueKey)
    const candidates = aimed === null ? [] : rows.filter(r=>r.agency===route.agency && r.route===rid && r.kind==='scheduled' && Math.abs(r.timestamp-aimed)<1)
    if(candidates.length>1)continue
    const observation = {kind:'realtime',timestamp:time,expected_at:iso(time),delay_seconds:delay,
      observed_at:num(update,'timestamp') ?? feedStamp, source_id:source.id, time_kind:call.departure?'departure':'arrival',
      uncertainty:num(event,'uncertainty')}
    if(candidates.length===1)Object.assign(candidates[0],observation)
    else rows.push({...observation,trip:normalized,sequence,stop_id:stop,service_date:day,agency:route.agency,route:rid,
      destination:journey?.destination || route.description || 'Destination non renseignée',line:route.name,color:route.color,
      scheduled_at:aimed!==null?iso(aimed):null,reservation_required:false,additional:true})
    matched++
  }
  return matched
}
export async function gtfsPredictions(source, rows, env, stopId, now, arrival=false, additionalRoutes=null) {
  const relevant = rows.filter(row => (source.network_ids || [source.network_id]).includes(row.agency))
  const rail = source.id === 'sncf'
  const refs = rail ? null : await alias(env,source.id + '/refs')
  if (!rail && !refs) throw sourceError('mapping_missing')
  const feed = await gtfsFeed(source.trip_updates_url, 180, now)
  const buckets = new Map()
  if (!rail) {
    await Promise.all([...new Set(relevant.map(r => bucket(r.trip)))].map(async b => {
      buckets.set(b, await alias(env, source.id + '/reverse/' + b))
    }))
  }
  const needed = new Set(relevant.flatMap(row=>rail ? [row.trip] : buckets.get(bucket(row.trip))?.[row.trip] || []))
  const updates = new Map()
  for (const entity of feed.entities) {
    const update = entity.tripUpdate
    const id = update?.trip?.tripId
    if (!id || (!needed.has(id) && !(additionalRoutes && update.stopTimeUpdate.some(call=>
      call.stopId && (refs ? refs.stops?.[call.stopId] : call.stopId) === stopId)))) continue
    if (!updates.has(id)) updates.set(id, [])
    updates.get(id).push(update)
  }
  let matched = 0
  const seen = new Set()
  for (const row of relevant) {
    if (row.kind !== 'scheduled') continue
    const ids = rail ? [row.trip] : buckets.get(bucket(row.trip))?.[row.trip] || []
    const possible = []
    for (const id of ids) {
      for (const update of updates.get(id) || []) {
        const observed = num(update,'timestamp') || feed.stamp
        if (!fresh(observed,now,180) && ![3,7].includes(update.trip.scheduleRelationship)) continue
        if (update.trip.startDate ? update.trip.startDate !== row.service_date : (localDay(observed) !== row.service_date || Math.abs(observed-row.timestamp) > 21600)) continue
        const route = rail ? update.trip.routeId : refs.routes?.[update.trip.routeId]
        if (route && route !== row.route) continue
        const prediction = forecast(update,row,refs,stopId,arrival)
        if (prediction) possible.push({ id, prediction: { ...prediction, observed_at: observed, source_id: source.id } })
      }
    }
    if (possible.length === 1) {
      Object.assign(row, possible[0].prediction)
      seen.add(possible[0].id+'|'+row.timestamp)
      matched++
    }
  }
  if (additionalRoutes) matched += await additionalCalls(updates,refs,rows,env,source,stopId,now,additionalRoutes,seen,feed.stamp)
  return { matched, timestamp: feed.stamp }
}
