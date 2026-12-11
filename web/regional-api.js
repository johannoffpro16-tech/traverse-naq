'use strict';
let offerWorker, offerSerial=0;
const pendingOffers=new Map();
function offerQuery(op,feed,p){
  if(!offerWorker){
    offerWorker=new Worker('/regional-worker.js');
    offerWorker.onmessage=({data:{id,error,result}})=>{
      const job=pendingOffers.get(id);
      if(!job)return;
      pendingOffers.delete(id);if(error)job.reject(Error(error));else job.resolve(result);
    };
    offerWorker.onerror=()=>{
      for(const job of pendingOffers.values())job.reject(Error('Le catalogue complémentaire est indisponible.'));
      pendingOffers.clear();offerWorker.terminate();offerWorker=null;
    };
  }
  return new Promise((resolve,reject)=>{
    const id=++offerSerial;pendingOffers.set(id,{resolve,reject});offerWorker.postMessage({id,op,feed,p});
  });
}
function offerKey(id){const m=/^(?:offer|live):([^:]+)/.exec(id || '');return m && Object.hasOwn(regionalOffers,m[1])?m[1]:null;}
function hasValue(o,k){return o && Object.hasOwn(o,k);}
function indexUpdates(message,now){
  const updates=new Map(), hdr=Number(message.header?.timestamp);
  if(!hdr || now-hdr>300 || hdr>now+60 || message.header.incrementality===1)return updates;
  for(const e of message.entity){
    const u=e.tripUpdate, ts=hasValue(u,'timestamp')?Number(u.timestamp):hdr;
    if(e.isDeleted || !u?.trip?.tripId || !ts || now-ts>300 || ts>now+60)continue;
    const k=u.trip.tripId;
    if(!updates.has(k))updates.set(k,[]);
    updates.get(k).push(u);
  }
  return updates;
}
function prediction(row,stop,feed,updates){
  const prefix=row.agency.split(':')[0], rawTrip=row.trip.startsWith(prefix+':VehicleJourney:')?row.trip.slice((prefix+':VehicleJourney:').length):row.trip;
  const candidates=updates.get(row.raw_trip || row.trip)||updates.get(rawTrip)||[];
  const valid=[];
  for(const u of candidates){
    const d=u.trip;
    if(d.startDate && d.startDate!==row.service_date)continue;
    const rr=d.routeId;
    if(rr && rr!==row.raw_route && rr!==row.route && row.route!==prefix+':Line:'+rr && feed.lines?.[rr]?.[0]!==row.line)continue;
    // Without a service date require a timestamped call from this instance of the trip.
    const scheduled=Date.parse(row.scheduled_at)/1000;
    const exact=u.stopTimeUpdate.filter(s=>s.stopId && s.stopId===stop);
    const match=exact.length===1 ? exact[0] : exact.find(s=>hasValue(s,'stopSequence') && s.stopSequence===row.sequence);
    if(!d.startDate){
      const epoch=Number(match?.departure?.time || match?.arrival?.time);
      if(!epoch || Math.abs(epoch-scheduled)>6*3600)continue;
    }
    if([3,7].includes(d.scheduleRelationship)){valid.push({...row,kind:'cancelled',expected_at:null});continue;}
    if(d.scheduleRelationship!==0 || !match || match.scheduleRelationship===2)continue;
    if(match.scheduleRelationship===1){valid.push({...row,kind:'skipped',expected_at:null});continue;}
    const ev=match.departure || match.arrival;
    if(!ev)continue;
    const time=hasValue(ev,'time')?Number(ev.time):hasValue(ev,'delay')?scheduled+ev.delay:null;
    if(!Number.isFinite(time) || time<=0 || Math.abs(time-scheduled)>12*3600)continue;
    valid.push({...row,kind:'realtime',expected_at:new Date(time*1000).toISOString(),timestamp:time,delay_seconds:time-scheduled,
      time_kind:match.departure?'departure':'arrival',uncertainty:ev.uncertainty || 0});
  }
  return valid.length===1?valid[0]:null;
}
const recentStops=new Map();
async function enrichBoard(board,params,remote,feedKey){
  const now=Date.now()/1000;
  const networks=new Set(board.items.map(r=>r.agency));if(params.network)networks.add(params.network);
  const feeds=regionalFeeds.filter(f=>!f.onlyPositions && [...networks].some(n=>includesNetwork(f,n)));
  const sources=await Promise.all(feeds.map(async feed=>{
    try{
      const data=await readRegionalMessage(feed);
      const updates=indexUpdates(data,now), ts=Number(data.header.timestamp);
      let platforms, extra=[];
      const stop=feedKey?params.id.slice(('offer:'+feedKey+':s:').length):params.id;
      // For imported aggregate rows, verify the producer's course, line, scheduled
      // time and physical platform together before translating different quay IDs.
      const native=!['tcl-tu','niort-tu','yelo-rt'].includes(feed.id);
      if(updates.size && !feedKey && native){
        const detail=recentStops.get(params.id) || await remote('/api/stop',{id:params.id});
        const eligible=board.items.map((row,index)=>({row,index})).filter(({row})=>
          row.kind==='scheduled' && includesNetwork(feed,row.agency) && row.service_date && row.scheduled_at);
        const sourceBoard=await offerQuery('platforms',feed.id,{stop:detail.stop,now,rows:eligible.map(e=>e.row)});
        platforms=new Map(eligible.map((e,i)=>[e.index,sourceBoard.mapped[i]]));
        for(const row of sourceBoard.rows){
          const routes=detail.routes.filter(r=>includesNetwork(feed,r.agency) && r.name===row.line);
          if(routes.length!==1)continue;
          const local=routes[0], candidate={...row,route:local.id,agency:local.agency};
          const live=prediction(candidate,row.raw_stop,feed,updates);
          if(live && live.timestamp>=now-30)extra.push({...live,prediction_source:feed.producer});
        }
      }
      return {feed,stop,updates,platforms,extra,status:now-ts<=300?'ok':'stale'};
    }catch{return {feed,status:'unavailable'};}
  }));
  const items=board.items.map((row,index)=>{
    if(row.kind!=='scheduled')return row;
    for(const s of sources){
      if(!s.updates || !includesNetwork(s.feed,row.agency))continue;
      const mapped=s.platforms?.get(index);
      const ref=mapped?{...row,raw_trip:mapped.trip,raw_route:mapped.route,sequence:mapped.sequence}:row;
      const best=prediction(ref,mapped?.stop || s.stop,s.feed,s.updates);
      if(best)return {...best,sequence:row.sequence,prediction_source:s.feed.producer};
    }
    return row;
  }).filter(r=>!feedKey || r.timestamp>=now-30).sort((a,b)=>a.timestamp-b.timestamp);
  for(const source of sources)for(const candidate of source.extra || []){
    const sameSlot=items.filter(r=>r.route===candidate.route && Date.parse(r.scheduled_at)===Date.parse(candidate.scheduled_at));
    if(!sameSlot.length)items.push({...candidate,source_only:true});
    else if(sameSlot.length===1 && sameSlot[0].kind==='scheduled' && normalize(sameSlot[0].destination)===normalize(candidate.destination)){
      const local=sameSlot[0];Object.assign(local,candidate,{trip:local.trip,sequence:local.sequence});
    }
  }
  items.sort((a,b)=>a.timestamp-b.timestamp);
  const shown=(feedKey || sources.some(s=>s.extra?.length))?items.slice(0,20):items;
  return {...board,items:shown,realtime_count:shown.filter(r=>r.kind==='realtime').length,
    prediction_sources:[...(board.prediction_sources || []),...sources.map(s=>({name:s.feed.producer,status:s.status}))]};
}
function offerNetworkRows(){
  return Object.entries(regionalOffers).map(([key,[id,name]])=>({id,name,...offerMetadata[key],positions_configured:true,predictions_configured:true}));
}
function localSourcesForArea(p){
  const box=p.bbox?.split(',').map(Number) || (p.lat!==undefined?[+p.lon-.025,+p.lat-.015,+p.lon+.025,+p.lat+.015]:null);
  return Object.keys(regionalOffers).filter(k=>{const m=offerMetadata[k];return !box || (m.east>=box[0] && m.north>=box[1] && m.west<=box[2] && m.south<=box[3]);});
}
async function regionalApi(path,p,remote){
  const op=path.replace('/api/',''),feed=offerKey(p.id || p.route || p.network);
  if(op==='networks'){
    const base=await remote(path,p);return {...base,items:[...base.items,...offerNetworkRows()].sort((a,b)=>a.name.localeCompare(b.name,'fr'))};
  }
  if(op==='departures'){
    if(feed){
      const items=await offerQuery(op,feed,{...p,now:Date.now()/1000});
      return enrichBoard({items,status:'ok',message:'Aucun départ prévu dans les 36 prochaines heures.'},p,remote,feed);
    }
    const args=offerKey(p.network)?{...p,network:''}:p;
    const board=await remote(path,args);return enrichBoard(board,args,remote,null);
  }
  if(feed && ['route','routes','stop','stops'].includes(op))return offerQuery(op,feed,p);
  if(op==='stop'){
    const result=await remote(path,p);
    if(recentStops.size>160)recentStops.clear();
    recentStops.set(p.id,result);return result;
  }
  if((op==='stops' && !p.network && !p.route && (p.bbox || p.q?.length>=2)) || op==='nearby'){
    const sources=localSourcesForArea(p);
    const [base,...extra]=await Promise.allSettled([remote(path,p),...sources.map(k=>offerQuery(op,k,p))]);
    if(base.status==='rejected' && !extra.some(r=>r.status==='fulfilled' && r.value.items.length))throw base.reason;
    const pools=[base,...extra].filter(r=>r.status==='fulfilled').map(r=>r.value);
    const items=pools.flatMap(v=>v.items),limit=op==='nearby'?5:(Number(p.limit)||80);
    if(op==='nearby')items.sort((a,b)=>a.metres-b.metres);
    else if(p.q){const q=normalize(p.q);const rank=s=>normalize(s.name)===q?0:normalize(s.name).startsWith(q)?1:2;items.sort((a,b)=>rank(a)-rank(b)||a.name.localeCompare(b.name,'fr'));}
    return {items:items.slice(0,limit),truncated:items.length>limit || pools.some(v=>v.truncated)};
  }
  return remote(path,p);
}
