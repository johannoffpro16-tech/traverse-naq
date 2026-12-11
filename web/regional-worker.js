'use strict';
importScripts('regional-sources.js', 'gtfs-unzip.js');
const bundles = new Map();
const decoder = new TextDecoder();
const daySeconds = 86400;
const weekdays = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const parisOffset = new Intl.DateTimeFormat('en', {timeZone:'Europe/Paris', timeZoneName:'longOffset'});
const normalized = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const publicId = (feed, type, raw) => 'offer:'+feed+':'+type+':'+raw;
const rawId = (id, feed, type) => id?.startsWith(publicId(feed,type,'')) ? id.slice(publicId(feed,type,'').length) : null;

function csvRows(text) {
  const result = [];
  let header, row = [], field = '', quoted = false;
  function end() {
    row.push(field);
    if (!header) header=row;
    else if (row.some(Boolean)) result.push(Object.fromEntries(header.map((k,i)=>[k,row[i] || ''])));
    row=[]; field='';
  }
  for (let i=0;i<text.length;i++) {
    const ch=text[i];
    if(ch==='"') {
      if(quoted && text[i+1]==='"'){field+='"';i++;} else quoted=!quoted;
    } else if(!quoted && ch===','){row.push(field);field='';}
    else if(!quoted && (ch==='\n' || ch==='\r')){if(ch==='\r' && text[i+1]==='\n')i++;end();}
    else field+=ch;
  }
  if(field || row.length)end();
  return result;
}
function table(bytes, name) {
  const suffix=name+'.txt';
  const files=fflate.unzipSync(bytes,{filter:f=>f.name.split('/').pop()===suffix && f.originalSize<=96*1024*1024});
  const first=Object.values(files)[0];
  return first ? csvRows(decoder.decode(first)) : [];
}
function gtfsTime(s) {
  if(!/^\d{1,3}:[0-5]\d:[0-5]\d$/.test(s))return null;
  const [h,m,sec]=s.split(':').map(Number);return h*3600+m*60+sec;
}
function offset(t) {
  const value=parisOffset.formatToParts(t*1000).find(p=>p.type==='timeZoneName').value;
  const m=/GMT([+-])(\d\d):(\d\d)/.exec(value);
  return m?(m[1]==='-'?-1:1)*(3600*Number(m[2])+60*Number(m[3])):0;
}
function distance(s,lat,lon) {
  return Math.round(111200*Math.hypot(s.lat-lat,(s.lon-lon)*Math.cos(lat*Math.PI/180)));
}
function parseBase(bytes,feed) {
  const agency=regionalOffers[feed]?.[0], stops=new Map(),routes=new Map();
  for(const s of table(bytes,'stops')){
    if((s.location_type && s.location_type!=='0') || !s.stop_lat || !s.stop_lon)continue;
    const lat=Number(s.stop_lat),lon=Number(s.stop_lon);
    if(!Number.isFinite(lat)||!Number.isFinite(lon))continue;
    stops.set(s.stop_id,{id:publicId(feed,'s',s.stop_id),name:s.stop_name,lat,lon,accessible:s.wheelchair_boarding});
  }
  const agencies=new Map(table(bytes,'agency').map(a=>[a.agency_id,a.agency_name]));
  for(const r of table(bytes,'routes')){
    const name=r.route_short_name || r.route_long_name || r.route_id;
    const description=[feed==='rrtl'?agencies.get(r.agency_id):'',r.route_long_name].filter(Boolean).join(' · ');
    routes.set(r.route_id,{id:publicId(feed,'r',r.route_id),name,description,agency,operator:r.agency_id,mode:Number(r.route_type),color:r.route_color || ''});
  }
  if(!stops.size || !routes.size)throw Error('Archive GTFS incomplète');
  return {bytes,stops,routes,feed};
}
async function load(feed) {
  let cached=bundles.get(feed);
  if(cached && Date.now()<cached.until)return cached.request;
  const urls=[feed==='rrtl'?'https://gtfs-rt.infra-hubup.fr/rrtl/current/gtfs':'/regional-offer/'+feed];
  if(regionalOffers[feed])urls.push('/offer-'+feed+'.zip');
  const request=(async()=>{
    for(const url of urls){
      try{
        const r=await fetch(url,{signal:AbortSignal.timeout(9000)});
        if(!r.ok)continue;
        const bytes=new Uint8Array(await r.arrayBuffer());
        if(bytes.length>24*1024*1024 || bytes[0]!==80 || bytes[1]!==75)continue;
        return parseBase(bytes,feed);
      }catch{ /* Une copie publiée avec le site est disponible pour les catalogues complémentaires. */ }
    }
    throw Error('Les données de ce réseau sont momentanément indisponibles.');
  })();
  cached={request,until:Date.now()+3*3600000};bundles.set(feed,cached);
  request.catch(()=>{if(bundles.get(feed)===cached)cached.until=Date.now()+30000;});
  return request;
}
function addTo(map,key,value,make) {
  if(!map.has(key))map.set(key,make());
  const list=map.get(key); if(list instanceof Set)list.add(value);else list.push(value);
}
function timetable(b) {
  if(b.times)return;
  const tr=new Map(table(b.bytes,'trips').map(t=>[t.trip_id,t]));
  const variable=new Set(table(b.bytes,'frequencies').map(f=>f.trip_id));
  const times=new Map(), stopRoutes=new Map(),routeStops=new Map(),shapes=new Map(), termini=new Map();
  let maxTime=86400;
  for(const t of tr.values())if(t.shape_id)addTo(shapes,t.route_id,t.shape_id,()=>new Set());
  for(const t of table(b.bytes,'stop_times')){
    const trip=tr.get(t.trip_id), sec=gtfsTime(t.departure_time || t.arrival_time);
    if(!trip || !b.stops.has(t.stop_id) || !b.routes.has(trip.route_id))continue;
    const seq=Number(t.stop_sequence),end=termini.get(t.trip_id);
    if(!end || seq>end.seq)termini.set(t.trip_id,{seq,name:b.stops.get(t.stop_id).name});
    addTo(stopRoutes,t.stop_id,trip.route_id,()=>new Set());
    addTo(routeStops,trip.route_id,t.stop_id,()=>new Set());
    if(sec===null || t.pickup_type==='1' || variable.has(t.trip_id))continue;
    maxTime=Math.max(maxTime,sec);
    addTo(times,t.stop_id,{trip:t.trip_id,route:trip.route_id,service:trip.service_id,seq:Number(t.stop_sequence),sec,
      dest:t.stop_headsign || trip.trip_headsign || b.routes.get(trip.route_id).description,reserve:['2','3'].includes(t.pickup_type)},()=>[]);
  }
  const calendars=new Map(table(b.bytes,'calendar').map(s=>[s.service_id,s]));
  const exceptions=new Map(table(b.bytes,'calendar_dates').map(e=>[e.service_id+'|'+e.date,e.exception_type]));
  Object.assign(b,{times,calendars,exceptions,maxTime,stopRoutes,routeStops,shapes,termini});
}
function routeDetail(b, key) {
  const route=b.routes.get(key); if(!route)throw Error('Ligne introuvable.');
  if(!b.tracks){
    b.tracks=new Map();
    for(const p of table(b.bytes,'shapes'))addTo(b.tracks,p.shape_id,[Number(p.shape_pt_sequence),Number(p.shape_pt_lat),Number(p.shape_pt_lon)],()=>[]);
    for(const line of b.tracks.values())line.sort((a,c)=>a[0]-c[0]);
  }
  const tracks=Array.from(b.shapes.get(key)||[],shape=>(b.tracks.get(shape)||[]).map(p=>p.slice(1))).filter(line=>line.length>1);
  return {route,tracks,stops:Array.from(b.routeStops.get(key)||[],s=>b.stops.get(s))};
}
function schedule(b,key,now) {
  const result=[], until=now+36*3600, rows=b.times.get(key)||[];
  for(let day=Math.floor((now-b.maxTime)/daySeconds); day<=Math.floor(until/daySeconds)+1; day++){
    const date=new Date(day*daySeconds*1000), dateKey=date.toISOString().slice(0,10).replace(/-/g,'');
    const start=day*daySeconds-offset(day*daySeconds+43200);
    for(const t of rows){
      const timestamp=start+t.sec;
      // Keep recently scheduled services so positive delays can move them back onto the board.
      if(timestamp<now-7200 || timestamp>until)continue;
      const ex=b.exceptions.get(t.service+'|'+dateKey), cal=b.calendars.get(t.service);
      if(ex?ex!=='1':!cal || dateKey<cal.start_date || dateKey>cal.end_date || cal[weekdays[date.getUTCDay()]]!=='1')continue;
      const r=b.routes.get(t.route);
      result.push({trip:t.trip,raw_route:t.route,raw_stop:key,service_date:dateKey,sequence:t.seq,agency:r.agency,
        route:r.id,line:r.name,color:r.color,destination:(!t.dest || /^\d+$/.test(t.dest)) ? (b.termini.get(t.trip)?.name || t.dest) : t.dest,scheduled_at:new Date(timestamp*1000).toISOString(),
        timestamp,kind:'scheduled',reservation_required:t.reserve});
    }
  }
  return result.sort((a,c)=>a.timestamp-c.timestamp);
}
async function query(op,feed,p) {
  const b=await load(feed);
  if(op==='rtRoutes')return Object.fromEntries([...b.routes].map(([key,r])=>[key,[r.name,r.color,r.operator]]));
  if(op==='platforms'){
    timetable(b);
    const nearby=[...b.stops].filter(([id,s])=>id===p.stop.id || distance(s,p.stop.lat,p.stop.lon)<=85);
    const mapped=[];
    for(const row of p.rows){
      const prefix=row.agency.split(':')[0]+':VehicleJourney:';
      const raw=row.trip.startsWith(prefix)?row.trip.slice(prefix.length):row.trip;
      const matches=[];
      for(const [id,s] of nearby){
        for(const candidate of b.times.get(id) || []){
          if(candidate.trip!==raw && candidate.trip!==row.trip)continue;
          const route=b.routes.get(candidate.route), sameId=id===p.stop.id;
          if(route.name!==row.line && candidate.route!==row.route)continue;
          if(!sameId && candidate.seq!==row.sequence && normalized(s.name)!==normalized(p.stop.name))continue;
          const date=row.service_date, day=Date.UTC(+date.slice(0,4),+date.slice(4,6)-1,+date.slice(6,8))/1000;
          const nativeTime=day-offset(day+43200)+candidate.sec;
          if(Math.abs(nativeTime-Date.parse(row.scheduled_at)/1000)>60)continue;
          matches.push({stop:id,trip:candidate.trip,route:candidate.route,sequence:candidate.seq});
        }
      }
      mapped.push(matches.length===1?matches[0]:null);
    }
    const named=nearby.filter(([id,s])=>id===p.stop.id || normalized(s.name)===normalized(p.stop.name));
    const exact=nearby.find(([id])=>id===p.stop.id);
    // Opposite platforms with the same name must not share predictions.
    const platform=exact || (named.length===1?named[0]:null);
    const rows=platform && p.now?schedule(b,platform[0],p.now):[];
    return {mapped,rows};
  }
  if(op==='routes')return {items:[...b.routes.values()]};
  const key=rawId(p.id,feed,'s'), route=rawId(p.route || p.id,feed,'r');
  if(op==='stops' || op==='nearby'){
    if(route)timetable(b);
    const box=p.bbox?.split(',').map(Number), q=normalized(p.q), limit=Number(p.limit)||80;
    const stops=[...b.stops].filter(([id,s])=>(!route || b.routeStops.get(route)?.has(id)) && (!q || normalized(s.name).includes(q)) &&
      (!box || (s.lon>=box[0] && s.lat>=box[1] && s.lon<=box[2] && s.lat<=box[3]))).map(([,s])=>s);
    if(op==='nearby')return {items:stops.map(s=>({...s,metres:distance(s,Number(p.lat),Number(p.lon))})).filter(s=>s.metres<=1500).sort((a,c)=>a.metres-c.metres).slice(0,5)};
    stops.sort((a,c)=>a.name.localeCompare(c.name,'fr'));
    return {items:stops.slice(0,limit),truncated:stops.length>limit};
  }
  timetable(b);
  if(op==='route')return routeDetail(b,route);
  if(!b.stops.has(key))throw Error('Arrêt introuvable.');
  if(op==='stop')return {stop:b.stops.get(key),routes:Array.from(b.stopRoutes.get(key)||[],r=>b.routes.get(r))};
  if(op==='departures')return schedule(b,key,p.now);
  throw Error('Donnée inconnue.');
}
self.onmessage=async({data:{id,op,feed,p}})=>{
  try{self.postMessage({id,result:await query(op,feed,p)});}
  catch(e){self.postMessage({id,error:e.message});}
};
