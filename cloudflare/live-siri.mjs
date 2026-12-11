import { XMLParser } from 'fast-xml-parser'
import siri from '../config/siri.json' with { type: 'json' }
import { bytes, fresh, memo, sourceError, nowSeconds } from './live-fetch.mjs'

const many = value => value == null ? [] : Array.isArray(value) ? value : [value]
const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, processEntities: false })
const enabled = new Set(Object.values(siri.networks).flat())
export const siriEnabled = network => enabled.has(network)
export const siriReport = { id: 'nam-siri', name: 'Nouvelle-Aquitaine Mobilités · SIRI', source_page: siri.source_page }
const escapeXml = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const stamp = text => typeof text === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(text) ? Date.parse(text) / 1000 : NaN
const label = v => typeof v === 'string' ? v : many(v).map(i => typeof i === 'string' ? i : i?.['#text']).find(Boolean) || ''
const yes = v => v === 'true' || v === '1'
const datasets = networks => Object.entries(siri.networks).filter(([, ids]) => !networks || ids.some(id => networks.has(id))).map(([id]) => id)

function find(root, key, result = []) {
  if (!root || typeof root !== 'object') return result
  for (const [k,v] of Object.entries(root)) {
    if (k === key) result.push(...many(v))
    else find(v, key, result)
  }
  return result
}
function frames(raw, kind) {
  const xml = new TextDecoder().decode(raw)
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw sourceError('invalid_response')
  const root = parser.parse('<Root>' + xml.replace(/<\?xml[^?]*\?>/g, '') + '</Root>')
  const found = find(root, kind+'Delivery')
  if (!found.length) throw sourceError('invalid_response')
  const good = found.filter(f => f.Status !== 'false' && !f.ErrorCondition && fresh(stamp(f.ResponseTimestamp), nowSeconds(), 180))
  if (!good.length) throw sourceError(found.some(f => f.ErrorCondition || f.Status==='false') ? 'provider_error' : 'stale')
  return good
}

// A singleton Durable Object serializes reservations across the provider's common API quota.
export class UpstreamQuota {
  constructor(state, env) { this.storage = state.storage; this.interval = env.TRAVERSE_OKINA_API_KEY ? 10 : 31 }
  async fetch() {
    const ok = await this.storage.transaction(async txn => {
      const now = nowSeconds()
      if ((await txn.get('nextAt') || 0) > now) return false
      await txn.put('nextAt', now + this.interval)
      return true
    })
    return new Response(null, { status: ok ? 204 : 429 })
  }
}
function soap(env, kind, names, routeOrStop='') {
  if (!names.length) throw sourceError('not_configured')
  const cacheKey = [kind,names.join(','),routeOrStop].join('|')
  return memo(cacheKey, kind === 'VehicleMonitoring' || kind === 'StopMonitoring' ? 30 : 75, async () => {
    const service = env.QUOTA.get(env.QUOTA.idFromName('nam-siri'))
    const gate = await service.fetch('https://quota.internal/reserve')
    if (!gate.ok) throw sourceError('rate_limited')
    const now = new Date().toISOString()
    const method = 'Get'+kind
    let fields = '<s:PreviewInterval>PT2H</s:PreviewInterval>'
    if (kind === 'VehicleMonitoring') fields = '<s:LineRef>'+escapeXml(routeOrStop)+'</s:LineRef>'
    if (kind === 'StopMonitoring') fields = '<s:MonitoringRef>'+escapeXml(routeOrStop)+'</s:MonitoringRef>'+fields
    const body = '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:w="http://wsdl.siri.org.uk" xmlns:s="http://www.siri.org.uk/siri"><soap:Body><w:'+method+'><ServiceRequestInfo><s:RequestTimestamp>'+now+'</s:RequestTimestamp><s:RequestorRef>Traverse</s:RequestorRef></ServiceRequestInfo><Request version="2.0"><s:RequestTimestamp>'+now+'</s:RequestTimestamp>'+fields+'</Request><RequestExtension/></w:'+method+'></soap:Body></soap:Envelope>'
    const headers = { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: method, datasetId: names.join(',') }
    if (env.TRAVERSE_OKINA_API_KEY) headers['X-Gravitee-Api-Key'] = env.TRAVERSE_OKINA_API_KEY
    return frames(await bytes(siri.endpoint,0,8*1024*1024,{method:'POST',headers,body,redirect:'manual'}),kind)
  })
}
function routeFor(ref, routes) { return routes.get(ref) ?? routes.get(String(ref).replace(/:LOC$/,'')) }
function tripId(j, route) {
  const raw = j.FramedVehicleJourneyRef?.DatedVehicleJourneyRef || j.DatedVehicleJourneyRef || ''
  const id = raw.replace(/:LOC$/,'').replace(':ServiceJourney:',':VehicleJourney:')
  return id && !id.includes(':') ? route.id.split(':')[0]+':VehicleJourney:'+id : id
}
export async function siriVehicles(env, routes, routeId, now) {
  const route = routes.get(routeId)
  if (!routeId) throw sourceError('select_line')
  if (!route || !enabled.has(route.agency)) throw sourceError('not_configured')
  const names = datasets(new Set([route.agency]))
  // Use only a feed-confirmed spelling of LineRef. Cache the reference longer than the timetable.
  const refs = await memo('nam-lines:'+names.join(','), 3600, async () => {
    const lookup = new Map()
    for (const f of await soap(env,'EstimatedTimetable',names)) {
      for (const ref of find(f,'LineRef')) {
        const match = routeFor(ref,routes)
        if (match) lookup.set(match.id,ref)
      }
    }
    return lookup
  })
  const ref = refs.get(routeId)
  if (!ref) throw sourceError('no_reference')
  const vehicles = []
  for (const f of await soap(env,'VehicleMonitoring',names,ref)) {
    for (const activity of find(f,'VehicleActivity')) {
      const j = activity.MonitoredVehicleJourney
      const observed = stamp(activity.RecordedAtTime)
      if (!j || !yes(j.Monitored) || !fresh(observed,now,180) || stamp(activity.ValidUntilTime) < now || routeFor(j.LineRef,routes)?.id !== routeId) continue
      const loc = j.VehicleLocation
      if (!loc?.Latitude || !loc.Longitude) continue
      const lat = Number(loc.Latitude), lon = Number(loc.Longitude)
      if (!Number.isFinite(lat) || Math.abs(lat)>90 || !Number.isFinite(lon) || Math.abs(lon)>180) continue
      const vehicle = j.VehicleRef || activity.ItemIdentifier
      if (!vehicle) continue
      vehicles.push({id:'nam:'+vehicle, network:route.agency, route:routeId, line:route.name, mode:route.mode, color:route.color,
        vehicle_label:null, destination:label(j.DestinationName) || null, trip_id:tripId(j,route) || null,
        lat,lon,timestamp:observed,bearing:j.Bearing && Number.isFinite(Number(j.Bearing)) ? Number(j.Bearing) : null,speed:null})
    }
  }
  return {vehicles}
}
function validSituation(s, now) {
  if (['closed','closing'].includes(s.Progress)) return false
  const periods = many(s.ValidityPeriod)
  return !periods.length || periods.some(p => (!p.StartTime || stamp(p.StartTime)<=now) && (!p.EndTime || now<stamp(p.EndTime)))
}
export async function siriAlerts(env, routes, network, now, railUrl) {
  const selected = network ? new Set([network]) : null
  const deliveries = railUrl ? frames(await bytes(railUrl,60,8*1024*1024),'SituationExchange') : await soap(env,'SituationExchange',datasets(selected))
  const items = []
  for (const f of deliveries) for (const s of find(f,'PtSituationElement')) {
    if (!fresh(stamp(f.ResponseTimestamp),now,180) || !validSituation(s,now)) continue
    const agencies = railUrl ? ['SNCF:Rail'] : new Set(find(s,'LineRef').map(ref=>routeFor(ref,routes)?.agency).filter(Boolean))
    for (const agency of agencies) {
      if (network && agency !== network) continue
      items.push({id:(railUrl?'sncf:':'nam:')+s.SituationNumber,network:agency,title:label(s.Summary)||label(s.Description)||'Information du réseau',description:label(s.Description)})
    }
  }
  return {items}
}

const datasetPreference = new Map()
export async function siriPredictions(env, rows, agencies, stop, now, arrival=false, railUrl=null, singleTrip=false, routes=null) {
  const names = datasets(agencies)
  const apply = (frames, timetable) => applyCalls(frames,timetable,rows,stop,now,arrival,railUrl,singleTrip,routes,agencies)
  if (railUrl) return apply(frames(await bytes(railUrl,60,8*1024*1024),'EstimatedTimetable'),true)
  const key = names.join(',')
  const preferET = (datasetPreference.get(key) || 0) > Date.now()
  const primary = preferET ? 'EstimatedTimetable' : 'StopMonitoring'
  const secondary = preferET ? 'StopMonitoring' : 'EstimatedTimetable'
  const get = kind => soap(env,kind,names,kind==='StopMonitoring' ? stop : '')
  let result
  try {
    result = apply(await get(primary),primary==='EstimatedTimetable')
    if (result.matched) return result
  } catch (error) {
    if (['rate_limited','access_denied','auth_required'].includes(error.sourceStatus)) throw error
  }
  if (!preferET) datasetPreference.set(key,Date.now()+600000)
  try {
    return apply(await get(secondary),secondary==='EstimatedTimetable')
  } catch (error) {
    if (result && error.sourceStatus==='rate_limited') return result
    throw error
  }
}
function applyCalls(deliveries,timetable,rows,stop,now,arrival,railUrl,singleTrip,routes,agencies) {
  const targetStop = railUrl ? 'FR:ScheduledStopPoint::'+stop.split('-').at(-1) : stop
  let matched = 0
  for (const frame of deliveries) {
    const observed = stamp(frame.ResponseTimestamp)
    if (!fresh(observed,now,180)) continue
    const journeys = timetable ? find(frame,'EstimatedVehicleJourney') : find(frame,'MonitoredStopVisit').map(v=>v.MonitoredVehicleJourney)
    for (const j of journeys) {
      if (!j || !yes(j.Monitored)) continue
      const calls = timetable ? many(j.EstimatedCalls?.EstimatedCall) : many(j.MonitoredCall)
      const routeId = String(j.LineRef || '').replace(/:LOC$/,'')
      for (const c of calls) {
        if (c.StopPointRef!==targetStop) continue
        const departure = !arrival && !!c.ExpectedDepartureTime
        const when = stamp(departure ? c.ExpectedDepartureTime : c.ExpectedArrivalTime)
        const aimed = stamp(departure ? c.AimedDepartureTime : c.AimedArrivalTime || (!arrival && c.AimedDepartureTime))
        const route = routes?.get(routeId)
        const id = tripId(j,{id:routeId})
        if (route && !singleTrip && agencies.has(route.agency) && !railUrl && id && Number.isFinite(when) && when>=now && when<=now+86400 &&
            !rows.some(r=>r.route===routeId && (r.trip===id && Math.abs(when-r.timestamp)<1 || Number.isFinite(aimed) && r.scheduled_at && Math.abs(aimed-Date.parse(r.scheduled_at)/1000)<1))) {
          if (yes(j.Cancellation) || ['cancelled','notExpected'].includes(c.DepartureStatus))continue
          rows.push({trip:id,sequence:c.Order && /^\d+$/.test(c.Order)?Number(c.Order):null,stop_id:stop,service_date:new Date((aimed || when)*1000).toISOString().slice(0,10).replaceAll('-',''),
            agency:route.agency,route:routeId,line:route.name,color:route.color,destination:label(j.DestinationName)||route.description,
            scheduled_at:Number.isFinite(aimed)?new Date(aimed*1000).toISOString():null,expected_at:new Date(when*1000).toISOString(),
            timestamp:when,kind:'realtime',source_id:'nam-siri',observed_at:observed,time_kind:departure?'departure':'arrival',
            delay_seconds:Number.isFinite(aimed)?when-aimed:null,reservation_required:false,additional:true})
          matched++
          continue
        }
        if (!Number.isFinite(aimed)) continue
        const matching = rows.filter(r=>r.kind==='scheduled' && r.route === routeId && Math.abs(aimed-r.timestamp)<1 &&
          (!railUrl || j.TrainNumbers?.TrainNumberRef===r.destination))
        const exact = matching.filter(r=>tripId(j,{id:routeId})===r.trip)
        const options = exact.length || singleTrip ? exact : matching
        if(options.length!==1)continue
        const row=options[0]
        if(yes(j.Cancellation))Object.assign(row,{kind:'cancelled',expected_at:null,delay_seconds:null})
        else if(['notExpected','cancelled'].includes(c.ArrivalStatus) || ['notExpected','cancelled'].includes(c.DepartureStatus)) Object.assign(row,{kind:'skipped',expected_at:null,delay_seconds:null})
        else if(Number.isFinite(when))Object.assign(row,{kind:'realtime',timestamp:when,expected_at:new Date(when*1000).toISOString(),delay_seconds:when-aimed,time_kind:departure?'departure':'arrival'})
        else continue
        Object.assign(row,{observed_at:observed,source_id:railUrl?'sncf-siri':'nam-siri'})
        matched++
      }
    }
  }
  return {matched}
}
