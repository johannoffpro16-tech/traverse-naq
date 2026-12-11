'use strict';
// Reuse the GTFS CSV reader, Paris service-day clock and bundled ZIP decoder.
importScripts('regional-worker.js');
const estimateCache = new Map();

async function loadEstimateData(url) {
  const response = await fetch(url, {signal: AbortSignal.timeout(20000)});
  if (!response.ok) throw Error('Horaires indisponibles');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if(bytes[0]!==80||bytes[1]!==75||bytes.length>48*1024*1024)throw Error('Archive GTFS invalide');
  const by = (file, key) => new Map(table(bytes,file).map(row=>[row[key],row]));
  const stops = by('stops','stop_id'), routes = by('routes','route_id'), trips = by('trips','trip_id');
  if(!trips.size || !stops.size || !routes.size)throw Error('Catalogue GTFS incomplet');
  const calendars = by('calendar','service_id'), exceptions = new Map();
  for (const e of table(bytes,'calendar_dates')) exceptions.set(e.service_id+'|'+e.date,e.exception_type);
  for (const f of table(bytes,'frequencies')) trips.delete(f.trip_id);
  for (const e of tableRecords(bytes,'stop_times')) {
    const t=trips.get(e.trip_id), s=stops.get(e.stop_id);
    const a=gtfsTime(e.arrival_time || e.departure_time), d=gtfsTime(e.departure_time || e.arrival_time);
    if (!t || !s || a===null || d===null || !s.stop_lat || !s.stop_lon) continue;
    (t.calls ||= []).push({seq:Number(e.stop_sequence),stop:e.stop_id,a,d,lat:+s.stop_lat,lon:+s.stop_lon,
      reserve:['2','3'].includes(e.pickup_type)||['2','3'].includes(e.drop_off_type)});
  }
  for(const t of trips.values()) t.calls?.sort((a,b)=>a.seq-b.seq);
  const shapes=new Map();
  for(const p of tableRecords(bytes,'shapes')) addTo(shapes,p.shape_id,[+p.shape_pt_sequence,+p.shape_pt_lat,+p.shape_pt_lon],()=>[]);
  for(const s of shapes.values()) s.sort((a,b)=>a[0]-b[0]);
  let lastDay='';
  for(const c of calendars.values())if(c.end_date>lastDay)lastDay=c.end_date;
  for(const k of exceptions.keys())if(k.slice(-8)>lastDay)lastDay=k.slice(-8);
  return {routes,trips,calendars,exceptions,shapes,segments:new Map(),lastDay};
}
function cachedData(url){
  const item=estimateCache.get(url);
  if(item && Date.now()-item.at<3600000)return item.promise;
  if(estimateCache.size>=3)estimateCache.delete(estimateCache.keys().next().value);
  const promise=loadEstimateData(url);
  estimateCache.set(url,{at:Date.now(),promise});
  promise.catch(()=>{if(estimateCache.get(url)?.promise===promise)estimateCache.delete(url);});
  return promise;
}
async function updatesFor(url,now) {
  if(!url)return new Map();
  const [rt,res]=await Promise.all([import('./gtfs-positions.mjs'),fetch(url,{signal:AbortSignal.timeout(6000)})]);
  if(!res.ok)throw Error('Prévisions indisponibles');
  const m=rt.default.transit_realtime.FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
  const stamp=Number(m.header.timestamp),updates=new Map();
  if(!Number.isFinite(stamp)||now-stamp>300||stamp>now+60||m.header.incrementality===1)return updates;
  for(const e of m.entity){
    const u=e.tripUpdate;if(e.isDeleted||!u?.trip?.tripId)continue;
    const at=Number(Object.hasOwn(u,'timestamp')?u.timestamp:stamp);
    if(!Number.isFinite(at)||now-at>300||at>now+60)continue;
    addTo(updates,u.trip.tripId,u,()=>[]);
  }
  return updates;
}
function timeline(calls,origin,u){
  let delay=u && Object.hasOwn(u,'delay')?u.delay:null;
  const bySeq=new Map(),byStop=new Map(), repeated=new Set(), seen=new Set();
  for(const c of calls){if(seen.has(c.stop))repeated.add(c.stop);seen.add(c.stop);}
  for(const e of u?.stopTimeUpdate || []){
    if(Object.hasOwn(e,'stopSequence'))bySeq.set(e.stopSequence,e);
    else if(e.stopId&&!repeated.has(e.stopId))byStop.set(e.stopId,e);
  }
  const time=(ev,scheduled)=>{
    if(ev && Object.hasOwn(ev,'time'))delay=Number(ev.time)-scheduled;
    else if(ev && Object.hasOwn(ev,'delay'))delay=ev.delay;
    return scheduled+(delay??0);
  };
  const out=[];
  for(const c of calls){
    const update=bySeq.get(c.seq)||byStop.get(c.stop);
    const e=update && (!update.stopId||update.stopId===c.stop)?update:null;
    if(e?.scheduleRelationship===1)continue;
    if(e?.scheduleRelationship===2)delay=null;
    const a=time(e?.arrival,origin+c.a), arrivalRT=delay!==null;
    const d=time(e?.departure,origin+c.d);
    if(!Number.isFinite(a+d)||d<a||(out.length&&a<out[out.length-1].d))return [];
    out.push({...c,a,d,arrivalRT,departureRT:delay!==null});
  }
  return out;
}
function separation(a,b){return Math.hypot((b[0]-a[0])*111200,(b[1]-a[1])*111200*Math.cos(a[0]*Math.PI/180));}
function section(data,shape,from,to){
  const key=JSON.stringify([shape,from.stop,to.stop]);
  if(data.segments.has(key))return data.segments.get(key);
  const a=[from.lat,from.lon],b=[to.lat,to.lon],points=data.shapes.get(shape)||[];
  let first=-1,startError=Infinity,best=Infinity,pair;
  for(let i=0;i<points.length;i++){
    const p=points[i].slice(1),endError=separation(p,b);
    if(first>=0 && endError<180 && startError+endError<best){
      best=startError+endError;pair=[first,i];
    }
    const error=separation(p,a);
    if(error<180 && error<=startError){first=i;startError=error;}
  }
  const path=pair?points.slice(pair[0],pair[1]+1).map(p=>p.slice(1)):[a,b];
  const lengths=[0];for(let i=1;i<path.length;i++)lengths.push(lengths[i-1]+separation(path[i-1],path[i]));
  const result={path,lengths,onShape:!!pair};data.segments.set(key,result);return result;
}
function locate(data,t,calls,now){
  for(let i=0;i<calls.length;i++){
    const c=calls[i],next=calls[i+1];
    if(now>=c.a && now<=c.d && !c.reserve)return {lat:c.lat,lon:c.lon,adjusted:c.arrivalRT||c.departureRT,method:'À un arrêt prévu'};
    if(!next||now<=c.d||now>=next.a||c.reserve||next.reserve)continue;
    const {path,lengths,onShape}=section(data,t.shape_id,c,next);
    const distance=lengths[lengths.length-1]*(now-c.d)/(next.a-c.d);
    let j=1;while(j<lengths.length-1 && lengths[j]<distance)j++;
    const f=(distance-lengths[j-1])/(lengths[j]-lengths[j-1]||1);
    return {lat:path[j-1][0]+f*(path[j][0]-path[j-1][0]),lon:path[j-1][1]+f*(path[j][1]-path[j-1][1]),
      adjusted:c.departureRT||next.arrivalRT,method:onShape?'Sur le tracé de la course':'Approximation en ligne droite entre deux arrêts'};
  }
}
function estimates(data,updates,p,now){
  const result=[],serviceDays=new Map(),routes=new Map(p.routes.map(r=>[r.id,r])),byName=new Map();
  for(const r of routes.values())addTo(byName,r.name,r,()=>[]);
  for(const t of data.trips.values()){
    const raw=data.routes.get(t.route_id),calls=t.calls;
    if(!raw||!calls||calls.length<2||(p.agency && raw.agency_id!==p.agency)||(!p.native && raw.agency_id!==p.network))continue;
    const line=raw.route_short_name||raw.route_long_name;
    const matching=byName.get(line);
    const exact=routes.get(t.route_id)||routes.get(p.network.split(':')[0]+':Line:'+t.route_id)||routes.get('offer:'+p.network.slice(5)+':r:'+t.route_id);
    const route=exact||(!p.exactRoutes && matching?.length===1?matching[0]:null);
    if(p.native && !route)continue;
    if(p.route && (route?.id||t.route_id)!==p.route)continue;
    const possible=updates.get(t.trip_id)||[];
    for(let day=Math.floor((now-calls[calls.length-1].d-86400)/daySeconds);day<=Math.floor(now/daySeconds)+1;day++){
      if(!serviceDays.has(day)){
        const date=new Date(day*daySeconds*1000);
        serviceDays.set(day,{origin:day*daySeconds-offset(day*daySeconds+43200),key:date.toISOString().slice(0,10).replace(/-/g,''),weekday:weekdays[date.getUTCDay()]});
      }
      const {origin,key,weekday}=serviceDays.get(day);
      if(!possible.length && (now<origin+calls[0].a||now>origin+calls[calls.length-1].d))continue;
      const cal=data.calendars.get(t.service_id), ex=data.exceptions.get(t.service_id+'|'+key);
      if(ex?ex!=='1':!cal||key<cal.start_date||key>cal.end_date||cal[weekday]!=='1')continue;
      const matches=possible.filter(u=> (!u.trip.routeId||u.trip.routeId===t.route_id) && (u.trip.startDate?u.trip.startDate===key:
        u.stopTimeUpdate.some(e=>{const c=calls.find(c=>e.stopId===c.stop||Object.hasOwn(e,'stopSequence')&&e.stopSequence===c.seq);const epoch=Number(e.arrival?.time||e.departure?.time);return c&&Math.abs(epoch-origin-c.a)<10800;})));
      if(matches.length>1 || matches.some(u=>u.trip.scheduleRelationship!==0))continue;
      if(!matches.length && (now<origin+calls[0].a||now>origin+calls[calls.length-1].d))continue;
      const pos=locate(data,t,timeline(calls,origin,matches[0]),now);
      if(pos && Number.isFinite(pos.lat+pos.lon) && (!p.bounds || (pos.lat>=p.bounds[0]&&pos.lat<=p.bounds[2]&&pos.lon>=p.bounds[1]&&pos.lon<=p.bounds[3])))result.push({...pos,estimated:true,id:'estimate:'+p.network+':'+key+':'+t.trip_id,network:p.network,trip_id:t.trip_id,route:route?.id||t.route_id,
        line:route?.name||line,color:route?.color||raw.route_color,destination:t.trip_headsign,timestamp:now});
    }
  }
  return result;
}
self.onmessage=async({data:p})=>{
  try{
    let [data,updates]=await Promise.all([cachedData(p.static).catch(error=>{if(!p.fallbackStatic)throw error;return null;}),updatesFor(p.rt,Date.now()/1000).catch(()=>new Map())]);
    if(p.fallbackStatic && (!data || data.lastDay<new Date().toISOString().slice(0,10).replace(/-/g,''))){
      data=await cachedData(p.fallbackStatic);updates=new Map();p.native=false;
    }
    self.postMessage({id:p.id,vehicles:estimates(data,updates,p,Math.floor(Date.now()/1000))});
  }catch{self.postMessage({id:p.id,error:true});}
};
