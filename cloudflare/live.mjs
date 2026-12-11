import sources from '../config/realtime.json' with { type: 'json' }
import { getRoutes, getStop } from './catalog.mjs'
import { nowSeconds, statusOf } from './live-fetch.mjs'
import { gtfsVehicles, gtfsAlerts, gtfsPredictions } from './live-gtfs.mjs'
import { siriVehicles, siriAlerts, siriPredictions, siriEnabled, siriReport } from './live-siri.mjs'
import { vehicleInfo } from './live-fleet.mjs'
import { cars17Positions } from './cars17.mjs'
export { UpstreamQuota } from './live-siri.mjs'

const sourceInfo = s => ({id:s.id,name:s.name,network_id:s.network_id,source_page:s.source_page})
async function lookup(info,load) {
  try {return {...info,status:'ok',...await load()}}
  catch(error) {return {...info,status:statusOf(error)}}
}
function collection(reports, key) {
  const values = reports.flatMap(r=>r[key]||[])
  const sources = reports.map(r=>Object.fromEntries(Object.entries(r).filter(([k])=>k!==key)))
  const status = !sources.length ? 'not_configured' : sources.every(r=>r.status==='ok') ? 'ok' : 'degraded'
  return {status,sources,[key]:values}
}

export async function live(path,q,env) {
  const network=q.get('network') || ''
  const route=q.get('route') || ''
  if(path==='/api/vehicle-info')return vehicleInfo(q)
  if(!['/api/live','/api/alerts','/api/realtime-status'].includes(path))return undefined
  const maritime=cars17Positions(env)
  const feeds=maritime ? [...sources,maritime] : sources
  if(path==='/api/realtime-status')return {siri:{},sources:feeds.map(s=>({...sourceInfo(s),network_ids:s.network_ids || [s.network_id],departures:!!s.trip_updates_url,vehicles:!!s.vehicles_url,alerts:!!s.alerts_url}))}
  const selected=feeds.filter(s=>!network || (s.network_ids || [s.network_id]).includes(network))
  const routes=new Map((await getRoutes(env)).map(r=>[r.id,r]))
  const now=nowSeconds()
  if(path==='/api/live'){
    const reports=selected.filter(s=>s.vehicles_url).map(s=>lookup(sourceInfo(s),()=>gtfsVehicles(s,routes,now,route)))
    if(!network || siriEnabled(network))reports.push(lookup({...siriReport,network_id:network},()=>siriVehicles(env,routes,route,now)))
    return collection(await Promise.all(reports),'vehicles')
  }
  const reports=selected.filter(s=>s.alerts_url).map(s=>lookup(sourceInfo(s),async()=>{
    try{return await gtfsAlerts(s,now)}
    catch(error){if(!s.sx_url)throw error;return siriAlerts(env,routes,network,now,s.sx_url)}
  }))
  if(!network || siriEnabled(network))reports.push(lookup({...siriReport,network_id:network},()=>siriAlerts(env,routes,network,now)))
  return collection(await Promise.all(reports),'items')
}
export async function enrichDepartures(schedule,q,env,{past=0,arrival=false,singleTrip=false}={}) {
  if(q.has('at'))return schedule
  const rows=schedule.items.map(row=>({...row}))
  const agencies=new Set(rows.map(r=>r.agency))
  const network=q.get('network')
  if(network)agencies.add(network)
  const stop=q.get('id')
  const now=nowSeconds()
  if (!agencies.size && stop) {
    const info = await getStop(stop,env)
    for (const route of info.routes || []) if (route.agency) agencies.add(route.agency)
  }
  const relevant=sources.filter(s=>s.trip_updates_url && (s.network_ids || [s.network_id]).some(n=>agencies.has(n)))
  const routes = !singleTrip && !past && !arrival && (relevant.length || [...agencies].some(siriEnabled)) ? new Map((await getRoutes(env)).map(r=>[r.id,r])) : null
  const reports=await Promise.all(relevant.map(s=>lookup(sourceInfo(s),()=>gtfsPredictions(s,rows,env,stop,now,arrival,routes))))
  if([...agencies].some(siriEnabled))reports.push(await lookup(siriReport,()=>siriPredictions(env,rows,agencies,stop,now,arrival,null,singleTrip,routes)))
  const rail=relevant.find(s=>s.et_url)
  if(rail && rows.some(r=>r.kind==='scheduled' && r.agency===rail.network_id && Math.abs(now-r.timestamp)<=3600)){
    reports.push(await lookup({id:'sncf-siri',name:'SNCF SIRI',source_page:rail.source_page},()=>siriPredictions(env,rows,agencies,stop,now,arrival,rail.et_url,singleTrip)))
  }
  const items=rows.filter(r=>(!network || r.agency===network) && r.timestamp>=now-past && r.timestamp<=now+86400).sort((a,b)=>a.timestamp-b.timestamp).slice(0,30)
  const count=items.filter(r=>r.kind==='realtime').length
  return {...schedule,items,status:items.length?'ok':schedule.status==='ok'?'no_departures':schedule.status,prediction_sources:reports,realtime_count:count,
    message:items.length?(count?'Prévisions et horaires théoriques distingués pour chaque passage.':'Horaires théoriques.'):schedule.message}
}
