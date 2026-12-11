'use strict';
const $ = id => document.getElementById(id);
const fmt = new Intl.NumberFormat('fr-FR');
const hour = value => new Date(value).toLocaleTimeString('fr-FR', {hour:'2-digit',minute:'2-digit',timeZone:'Europe/Paris'});
const state = {networks:[],meta:{},network:'',tab:'networks',query:'',routes:[],route:'',live:true,bikes:false,stop:null,selection:0};
let favorites = [];
try { favorites = JSON.parse(localStorage.getItem('traverse.favorites') || '[]'); if (!Array.isArray(favorites)) favorites=[]; } catch { /* Stockage privé ou indisponible. */ }
function node(tag, cls, text) { const n=document.createElement(tag); if(cls)n.className=cls; if(text!==undefined)n.textContent=text; return n; }
function color(value) { return /^[0-9a-f]{6}$/i.test(value || '') ? '#'+value : '#146653'; }
function foreground(value) {const c=color(value).slice(1);return (parseInt(c.slice(0,2),16)*299+parseInt(c.slice(2,4),16)*587+parseInt(c.slice(4,6),16)*114)/1000>155?'#183d35':'#ffffff';}
function toast(message) { $('toast').textContent=message; $('toast').hidden=false;clearTimeout(toast.timer);toast.timer=setTimeout(()=>$('toast').hidden=true,5000); }
function api(path,params={}) { return regionalApi(path,params,remoteApi); }
async function remoteApi(path, params={}) {
  const query=new URLSearchParams(Object.entries(params).filter(([,v])=>v!=='' && v!==null));
  const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),25000);
  try {
    const r=await fetch((window.TRAVERSE_API || '')+path+(query.size?'?'+query:''),{signal:controller.signal});
    if(!r.ok) { let message='Le service est indisponible ('+r.status+').';try {message=(await r.json()).message || message;}catch {}throw Error(message); }
    return await r.json();
  } catch (error) {
    if (error.name === 'AbortError') throw Error('Le service Traverse met trop de temps à répondre. Réessayez dans un instant.');
    if (error instanceof TypeError) throw Error('Connexion au service Traverse interrompue. Réessayez dans un instant.');
    throw error;
  } finally {clearTimeout(timer);}
}
const map=L.map('map',{zoomControl:false,preferCanvas:true,maxZoom:19}).setView([45.25,0.25],7);
L.control.zoom({position:'bottomright'}).addTo(map);
try {
  if(!document.createElement('canvas').getContext('webgl2'))throw Error();
  L.maplibreGL({style:{version:8,sources:{osm:{type:'raster',tileSize:256,tiles:[window.TRAVERSE_TILES],attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'}},layers:[{id:'osm',type:'raster',source:'osm'}]}}).addTo(map);
} catch {L.tileLayer(window.TRAVERSE_TILES,{maxZoom:19,attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'}).addTo(map);}
function clusters(kind,label,zoom) {return L.markerClusterGroup({maxClusterRadius:45,disableClusteringAtZoom:zoom,showCoverageOnHover:false,animate:false,iconCreateFunction:c=>L.divIcon({className:'cluster '+kind,html:'<b>'+c.getChildCount()+'</b><small>'+label+'</small>',iconSize:[46,46]})}).addTo(map);}
const networkLayer=clusters('network-cluster','réseaux',11),stopLayer=L.layerGroup().addTo(map),trackLayer=L.layerGroup().addTo(map),vehicleLayer=clusters('vehicle-cluster','véh.',15),bikeLayer=clusters('bike-cluster','stations',15),selectionLayer=L.layerGroup().addTo(map),locationLayer=L.layerGroup().addTo(map),journeyLayer=L.layerGroup().addTo(map);
const regionBounds=[[42.77,-1.92],[47.18,2.64]];
let searchSerial=0,stopsSerial=0,bikesSerial=0;
let refreshDepartures=null;
const natural=new Intl.Collator('fr',{numeric:true,sensitivity:'base'});
const charenteMaritimeCars='CHARENTE_MARITIME:Operator:17';
const charenteMaritimeMap='Cars régionaux de Charente-Maritime';
// Links from the operator's public passenger directory. Line 150 uses a separate feed.
const maritimePassengerLines={
  '142': {path:'r/klittoral_V125:RTE:142'},
  '150': {path:'r/ocecars_V29:RTE:150'},
  '154': {path:'r/klittoral_V125:RTE:154'},
  '1451': {path:'r/klittoral_V125:RTE:1451',title:'Saint-Pierre-d’Oléron – Surgères'}
};
function passengerLineRow(number,line){
  return resultRow('Ligne '+number,charenteMaritimeMap+' · '+line.title+' · Suivi Hubup','↗',
    ()=>openPartnerMap(charenteMaritimeMap,line.path,'Ligne '+number));
}
function empty(message) { $('results').replaceChildren(node('p','empty',message)); }
function count(n) { $('list-count').textContent=fmt.format(n); }
function resultRow(title,subtitle,tile,action,tileColor) {
  const b=node('button','result');b.type='button';
  const icon=node('span','tile',tile);if(tileColor){icon.style.background=color(tileColor);icon.style.color=foreground(tileColor);icon.style.borderColor=color(tileColor);}
  const text=node('span','text');text.append(node('strong','',title),node('span','sub',subtitle));b.append(icon,text,node('span','arrow','›'));b.addEventListener('click',action);return b;
}
function lineBadge(r) {const b=node('button','line-badge',r.name || r.line);b.style.background=color(r.color);b.style.color=foreground(r.color);b.title=r.description || r.name || r.line;b.addEventListener('click',()=>showRoute(r.id || r.route));return b;}
function currentNetwork(){return state.networks.find(n=>n.id===state.network);}
function bearingLabel(value) {
  if(value===null || value===undefined || !Number.isFinite(Number(value)))return 'Direction non fournie';
  const bearing=((Number(value)%360)+360)%360;
  const points=['N','NE','E','SE','S','SO','O','NO'];
  return Math.round(bearing)+'° · '+points[Math.round(bearing/45)%8];
}
function heading(text,n){$('list-title').textContent=text;count(n);}
function setTab(tab) {
  state.tab=tab;document.querySelectorAll('[data-tab]').forEach(b=>{b.classList.toggle('active',b.dataset.tab===tab);b.setAttribute('aria-pressed',String(b.dataset.tab===tab));});renderResults();
}
async function chooseNetwork(id,fly=true) {
  state.network=id;state.route='';state.stop=null;state.query='';$('search').value='';state.selection++;$('network').value=id;trackLayer.clearLayers();selectionLayer.clearLayers();journeyLayer.clearLayers();$('details').hidden=true;
  renderPartnerMaps(id);
  const n=currentNetwork();$('location-label').textContent=n?.name || 'Nouvelle-Aquitaine';
  state.routes=[];if(fly){if(n && n.south!==null)map.fitBounds([[n.south,n.west],[n.north,n.east]],{padding:[35,35],maxZoom:13});else map.fitBounds(regionBounds);}
  renderNetworkMarkers();renderLive();
  const selected=id;
  try {const data=await api('/api/routes',{network:id});if(state.network!==selected)return;state.routes=data.items;renderResults();} catch(e) {empty(e.message);}
  loadStops();loadLive();if(state.bikes)loadBikes();
}
function renderNetworkMarkers() {
  networkLayer.clearLayers();if(state.network || map.getZoom()>=11)return;
  for(const n of state.networks) {
    if(n.south===null)continue;
    const marker=L.marker([(n.south+n.north)/2,(n.west+n.east)/2],{icon:L.divIcon({className:'network-pin',html:String(n.routes),iconSize:[30,30]}),title:n.name});
    marker.bindTooltip(node('span','',n.name+' · '+n.routes+' lignes'));marker.on('click',()=>chooseNetwork(n.id));marker.addTo(networkLayer);
  }
}
async function renderResults() {
  const serial=++searchSerial;
  if(state.tab==='favorites') {
    heading('Vos arrêts favoris',favorites.length);$('results').replaceChildren();
    if(!favorites.length)return empty('Enregistrez un arrêt depuis sa fiche pour le retrouver ici.');
    for(const s of favorites)if(s && typeof s.id==='string' && typeof s.name==='string')$('results').append(resultRow(s.name,'Arrêt enregistré','☆',()=>showStop(s.id)));
    return;
  }
  const globalLine=state.tab==='networks' && !state.network && /^(?:ligne\s+)?([a-z]*\d+[a-z]*)$/i.exec(state.query.trim());
  if(globalLine){
    const number=globalLine[1].toLowerCase(), list=$('results'), routes=new Map(), stations=[];
    let finished=false,available=false;
    const present=()=>{
      if(serial!==searchSerial)return;
      const partner=maritimePassengerLines[number];
      const showPartner=partner?.title && ![...routes.values()].some(r=>r.agency===charenteMaritimeCars);
      const total=routes.size+stations.length+(showPartner?1:0);
      if(!total && !finished)return;
      list.replaceChildren();heading('Lignes et arrêts',total);
      if(showPartner)list.append(passengerLineRow(number,partner));
      for(const r of routes.values()){
        const network=state.networks.find(n=>n.id===r.agency);
        list.append(resultRow('Ligne '+r.name,[network?.name,r.description].filter(Boolean).join(' · '),modeIcon(r.mode),()=>showRoute(r.id),r.color));
      }
      for(const stop of stations)list.append(resultRow(stop.name,'Arrêt · '+stop.id,'○',()=>showStop(stop.id)));
      if(!total)empty(available?'Aucun résultat dans les données importées.':'Recherche indisponible. Réessayez dans un instant.');
    };
    const addRoutes=({items})=>{
      available=true;
      for(const r of items)if(String(r.name).toLowerCase()===number)routes.set(r.id,r);
      present();
    };
    heading('Lignes et arrêts',0);empty('Recherche de la ligne…');present();
    const tasks=[api('/api/routes',{q:number}).then(addRoutes),
      ...Object.keys(regionalOffers).map(key=>offerQuery('routes',key,{}).then(addRoutes))];
    if(state.query.length>=2)tasks.push(api('/api/stops',{q:state.query,limit:80}).then(({items})=>{available=true;stations.push(...items);present();}));
    await Promise.allSettled(tasks);finished=true;present();return;
  }
  if(state.tab==='stops' || (state.query.length>=2 && !state.network)) {
    heading('Rechercher un arrêt',0);empty('Recherche des arrêts…');
    try {const data=await api('/api/stops',{q:state.query,network:state.network,limit:80});if(serial!==searchSerial)return;
      const matchedNetworks=state.tab==='networks' ? state.networks.filter(n=>networkMatches(n,normalize(state.query))) : [];
      $('results').replaceChildren();heading('Résultats',data.items.length+matchedNetworks.length);
      for(const n of matchedNetworks)$('results').append(resultRow(n.name,n.routes+' lignes · '+fmt.format(n.stops)+' arrêts','↗',()=>chooseNetwork(n.id)));
      for(const s of data.items)$('results').append(resultRow(s.name,'Arrêt · '+s.id,'○',()=>showStop(s.id)));
      if(!data.items.length && !matchedNetworks.length)empty('Aucun résultat dans les données importées.');
      if(data.truncated)$('results').append(node('p','empty','Premiers résultats affichés. Précisez le nom ou choisissez un réseau.'));
    }catch(e){if(serial===searchSerial)empty(e.message);}return;
  }
  const q=normalize(state.query);
  if(state.network) {
    const query=q.replace(/^ligne\s+(?=\d)/,'');
    const routes=state.routes.filter(r=>normalize(r.name+' '+r.description).includes(query)).sort((a,b)=>natural.compare(a.name,b.name));
    const extra=state.network===charenteMaritimeCars?Object.entries(maritimePassengerLines).filter(([number,line])=>
      line.title && normalize(number+' '+line.title).includes(query) && !state.routes.some(r=>r.name===number)):[];
    heading('Les lignes du réseau',routes.length+extra.length);$('results').replaceChildren();
    for(const r of routes)$('results').append(resultRow(r.name,r.description || modeName(r.mode),modeIcon(r.mode),()=>showRoute(r.id),r.color));
    for(const [number,line] of extra)$('results').append(passengerLineRow(number,line));
    if(!routes.length && !extra.length)empty('Aucune ligne trouvée. Pour chercher un arrêt, ouvrez l’onglet Arrêts.');
  } else {
    const networks=state.networks.filter(n=>networkMatches(n,q));heading('Explorer la région',networks.length);$('results').replaceChildren();
    for(const n of networks)$('results').append(resultRow(n.name,n.routes+(n.routes===1?' ligne · ':' lignes · ')+fmt.format(n.stops)+' arrêts',modeIcon(n.modes?.length===1?n.modes[0]:3),()=>chooseNetwork(n.id)));
    if(!networks.length)empty('Aucun réseau trouvé.');
  }
}
function networkMatches(n,q){
  const aliases=n.id==='live:rrtl'?'Couralin Dax Yégo Biscabus Biscarrosse Côte Landes Nature Escape Tè Pays Tarusate Zen en Bus Landes scolaires': '';
  return normalize(n.name+' '+aliases).includes(q);
}
function normalize(s){return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();}
function modeName(mode){return ({0:'Tramway',1:'Métro',2:'Train',3:'Bus / car',4:'Bateau',5:'Tram à traction par câble',6:'Téléphérique',7:'Funiculaire',11:'Trolleybus',12:'Monorail'})[mode] || 'Transport';}
function modeIcon(mode){return ({0:'T',2:'TER',3:'↗',4:'≈'})[mode] || '↗';}
async function loadStops() {
  const serial=++stopsSerial;stopLayer.clearLayers();renderNetworkMarkers();
  if(map.getZoom()<11 && !state.route){$('map-hint').textContent='Choisissez un réseau ou zoomez pour voir les arrêts.';return;}
  try {const b=map.getBounds();const data=await api('/api/stops',{network:state.network,route:state.route,bbox:[b.getWest(),b.getSouth(),b.getEast(),b.getNorth()].join(','),limit:900});if(serial!==stopsSerial)return;
    for(const s of data.items)L.circleMarker([s.lat,s.lon],{radius:4,color:'#42684d',weight:1.5,fillColor:'#ffffff',fillOpacity:1}).bindTooltip(node('span','',s.name)).on('click',()=>showStop(s.id,false)).addTo(stopLayer);
    $('map-hint').textContent=data.truncated?'Zone dense : zoomez pour afficher tous les arrêts.':data.items.length+' arrêts dans cette zone · cliquez pour les passages';
  }catch(e){if(serial===stopsSerial)$('map-hint').textContent=e.message;}
}
async function showRoute(id) {
  const serial=++state.selection;state.stop=null;state.route=id;showDetails('Chargement de la ligne…');
  try {const d=await api('/api/route',{id});if(serial!==state.selection)return;
    if(state.network!==d.route.agency){state.network=d.route.agency;renderPartnerMaps(state.network);$('network').value=state.network;$('location-label').textContent=currentNetwork()?.name || 'Réseau';const routes=await api('/api/routes',{network:state.network});if(serial!==state.selection)return;state.routes=routes.items;renderResults();}
    trackLayer.clearLayers();selectionLayer.clearLayers();networkLayer.clearLayers();
    const group=L.featureGroup();for(const coords of d.tracks)if(coords.length>1)L.polyline(coords,{color:color(d.route.color),weight:4,opacity:.8}).addTo(group);
    group.addTo(trackLayer);if(group.getLayers().length)map.fitBounds(group.getBounds(),{padding:[40,40],maxZoom:14});else if(d.stops.length)map.fitBounds(L.latLngBounds(d.stops.map(s=>[s.lat,s.lon])),{padding:[40,40],maxZoom:14});
    const box=$('details-body');box.replaceChildren(node('p','label',modeName(d.route.mode)),node('h2','',d.route.name+' · '+d.route.description),node('p','',d.stops.length+' points d’arrêt · toutes les variantes de tracé disponibles'));
    const partner=hubupRoute(d.route);
    if(partner){
      const live=node('button','secondary','Suivre la '+d.route.name+' sur Hubup');live.type='button';
      live.onclick=()=>openPartnerMap(partner.network,partner.path,'Ligne '+d.route.name);
      box.append(live,node('p','source-note','La carte de l’exploitant affiche les cars qui transmettent leur position.'));
    }
    if(!d.tracks.length)box.append(node('p','warning','Tracé non fourni par la source. Les arrêts restent consultables.'));
    const reset=node('button','secondary','Effacer le tracé');reset.onclick=()=>{state.route='';state.selection++;trackLayer.clearLayers();$('details').hidden=true;loadStops();loadLive();};box.append(reset);
    const list=node('div','');for(const s of d.stops)list.append(resultRow(s.name,'Consulter les passages','○',()=>showStop(s.id)));box.append(list);$('details').scrollTop=0;loadStops();loadLive();
  }catch(e){if(serial===state.selection)showDetails(e.message);}
}
function showDetails(message){$('details').hidden=false;$('details-body').replaceChildren(node('p','',message));$('details').scrollTop=0;}
function showVehicle(vehicle) {
  const serial=++state.selection;state.stop=null;showDetails('');
  const box=$('details-body'),network=state.networks.find(n=>n.id===vehicle.network)?.name || vehicle.network_name || vehicle.network || 'Réseau non identifié';
  if(vehicle.estimated){
    box.append(node('p','label','POSITION ESTIMÉE'),node('h2','','Ligne '+vehicle.line),
      node('p','',network+(vehicle.destination?' · Vers '+vehicle.destination:'')),
      node('p','',vehicle.adjusted?'Calculée avec les prévisions GTFS-RT de la course.':'Calculée sur les horaires théoriques. La circulation du véhicule reste à confirmer.'),
      node('p','muted',vehicle.method+' · calcul à '+hour(vehicle.timestamp*1000)));
    if(vehicle.route){const link=node('button','secondary','Voir la ligne');link.onclick=()=>showRoute(vehicle.route);box.append(link);}
    return;
  }
  box.append(node('p','label',vehicle.delayed?'DERNIÈRE POSITION CONNUE':'VÉHICULE EN TEMPS RÉEL'),node('h2','',vehicle.line && vehicle.line!=='?'?'Ligne '+vehicle.line:'Véhicule'));
  const facts=node('dl','vehicle-facts');
  const addFact=(label,value)=>{const row=node('div','vehicle-fact'),term=node('dt','',label),detail=node('dd','',value);row.append(term,detail);facts.append(row);};
  addFact('Réseau',network);
  if(vehicle.position_source)addFact('Source de la position',vehicle.position_source);
  if(vehicle.vehicle_label)addFact('Libellé véhicule',vehicle.vehicle_label);
  if(vehicle.destination)addFact('Destination annoncée',vehicle.destination);
  if(vehicle.stop_name){const status=({STOPPED_AT:'À l’arrêt',IN_TRANSIT_TO:'En route vers',INCOMING_AT:'À l’approche de'})[vehicle.stop_status] || 'Arrêt signalé';addFact(status,vehicle.stop_name);}
  addFact('Dernière position reçue',vehicle.timestamp?hour(vehicle.timestamp*1000):'Heure non fournie');
  addFact('Cap du véhicule',bearingLabel(vehicle.bearing));
  if(vehicle.speed!==null && vehicle.speed!==undefined && Number.isFinite(Number(vehicle.speed)))addFact('Vitesse estimée',fmt.format(Math.round(Number(vehicle.speed)*3.6))+' km/h');
  addFact('Position',Number(vehicle.lat).toFixed(5)+' · '+Number(vehicle.lon).toFixed(5));
  box.append(facts,node('p','muted','Informations issues des flux du réseau et, lorsque la course correspond exactement, des horaires GTFS importés. Les caractéristiques comme le constructeur, le modèle ou l’historique ne sont affichées que si une source autorisée les fournit.'));
  if(offerKey(vehicle.network)){
    const id=vehicle.route || vehicle.offer_route;
    if(id){const link=node('button','secondary','Voir la ligne et ses arrêts');link.onclick=()=>showRoute(id);box.append(link);}
    return;
  }
  const tcPanel=node('section','tcinfos-panel'),tcTitle=node('h3','','Fiche matériel'),tcStatus=node('p','muted','Recherche de la fiche TC-Infos…');tcPanel.append(tcTitle,tcStatus);box.append(tcPanel);
  api('/api/vehicle-info',{network:vehicle.network,label:vehicle.vehicle_label || '',vehicle:vehicle.id || '',registration:vehicle.registration || '',mode:vehicle.mode ?? ''}).then(data=>{
    if(serial!==state.selection)return;
    if(data.status!=='ok' || !data.item){tcStatus.textContent=data.status==='unsupported'?'Fiche TC-Infos non configurée pour ce réseau.':data.status==='unavailable'?data.message:'Aucune correspondance fiable trouvée dans le parc de ce réseau.';return;}
    const record=data.item,material=node('dl','vehicle-facts');
    const fields=[['Numéro de parc',record.number],['Constructeur',record.manufacturer],['Modèle',record.model],['Immatriculation',record.registration],['Mise en circulation',record.first_registered],['Arrivée sur le réseau',record.network_arrival],['Exploitant',record.operator],['Dépôt',record.depot]];
    for(const [label,value] of fields)if(value){const row=node('div','vehicle-fact');row.append(node('dt','',label),node('dd','',value));material.append(row);}
    const alreadyShown=new Set(['numero','constructeur','modele','immatriculation','miseen circulation','arriveesurlereseau','exploitant','depot'].map(value=>value.replace(/[^a-z0-9]/g,'')));
    const extra=[...Object.entries(record.details || {}),...Object.entries(record.history || {})].filter(([label,value])=>value && !alreadyShown.has(label.toLocaleLowerCase('fr-FR').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]/g,'')));
    if(extra.length){material.append(node('div','vehicle-fact vehicle-fact-heading', 'Autres caractéristiques et historique'));for(const [label,value] of extra){const row=node('div','vehicle-fact'),term=node('dt','',label),detail=node('dd','',value);row.append(term,detail);material.append(row);}}
    tcStatus.remove();tcPanel.append(material,node('p','source-note','Données reprises des fiches TC-Infos avec autorisation · fiche véhicule '+(record.tc_infos_id || 'réseau')));
  }).catch(()=>{if(serial===state.selection)tcStatus.textContent='Les fiches de parc sont momentanément indisponibles.';});
  if(vehicle.route){const line=node('button','secondary','Voir la ligne et ses arrêts');line.onclick=()=>{if(serial===state.selection)showRoute(vehicle.route);};box.append(line);}
  $('details').scrollTop=0;
}
async function showStop(id,fly=true) {
  const serial=++state.selection;state.stop=id;showDetails('Chargement de l’arrêt…');
  try {const d=await api('/api/stop',{id});if(serial!==state.selection)return;
    selectionLayer.clearLayers();L.circleMarker([d.stop.lat,d.stop.lon],{radius:9,color:'#164e43',weight:3,fillColor:'#dbe8bb',fillOpacity:1}).addTo(selectionLayer);if(fly)map.setView([d.stop.lat,d.stop.lon],Math.max(map.getZoom(),15));
    const box=$('details-body');box.replaceChildren(node('p','label','ARRÊT'),node('h2','',d.stop.name));
    const accessible=d.stop.accessible==='1'?'Accessibilité fauteuil déclarée':d.stop.accessible==='2'?'Non accessible aux fauteuils selon la source':'Accessibilité non renseignée';box.append(node('p','',accessible));
    const fav=node('button','secondary',favorites.some(s=>s.id===id)?'★ Retirer des favoris':'☆ Enregistrer cet arrêt');
    fav.onclick=()=>{const has=favorites.some(s=>s.id===id);favorites=has?favorites.filter(s=>s.id!==id):[...favorites,{id,name:d.stop.name}];try{localStorage.setItem('traverse.favorites',JSON.stringify(favorites));}catch{toast('Le navigateur ne permet pas de conserver vos favoris.');}fav.textContent=has?'☆ Enregistrer cet arrêt':'★ Retirer des favoris';if(state.tab==='favorites')renderResults();};box.append(fav);
    const actions=node('div','journey-actions');
    for(const [side,label] of [['from','Partir d’ici'],['to','Aller ici']]) {
      const action=node('button','secondary',label);
      action.onclick=()=>{
        setJourneyStop(side,id,d.stop.name);
        planner.showModal();
        $('plan-'+(side==='from'?'to':'from')).focus();
      };
      actions.append(action);
    }
    box.append(actions);
    const badges=node('div','');for(const r of d.routes)badges.append(lineBadge(r));box.append(node('h3','','Lignes desservant cet arrêt'),badges,node('h3','','Prochains passages'));
    const list=node('div','','Chargement des prévisions…');box.append(list,node('p','muted','« Prévision réseau » provient du temps réel publié par le réseau. « Théorique » reste l’horaire du calendrier. Les sources peuvent ne couvrir qu’une partie des passages.'));$('details').scrollTop=0;
    let loading=false;
    refreshDepartures=async()=>{if(serial!==state.selection || loading)return;loading=true;
      try {const times=await api('/api/departures',{id,network:state.network});if(serial!==state.selection)return;renderDepartures(times,list);}
      catch(e){if(serial===state.selection)list.replaceChildren(node('p','warning',e.message));}
      finally{loading=false;}
    };
    await refreshDepartures();
  }catch(e){if(serial===state.selection)showDetails(e.message);}
}
function renderDepartures(times,list) {
  list.replaceChildren();
  if(!times.items.length)list.append(node('p',times.status==='not_installed'?'warning':'muted',times.message));
  const sources=times.prediction_sources || [];
  const delayed=sources.find(s=>s.status==='rate_limited');
  const broken=sources.filter(s=>!['ok','rate_limited'].includes(s.status));
  if(delayed)list.append(node('p','source-note','Actualisation SIRI en attente · quota du fournisseur'+(delayed.retry_after?' · environ '+delayed.retry_after+' s':'')));
  if(broken.length)list.append(node('p','source-note','Certaines prévisions sont indisponibles. Les horaires théoriques restent identifiés.'));
  if(sources.length && !times.realtime_count)list.append(node('p','source-note','Aucune prévision récente rapprochée pour cet arrêt.'));
  for(const t of times.items){
    const cancelled=['cancelled','skipped'].includes(t.kind),live=t.kind==='realtime';
    const row=node('div','departure'+(live?' realtime':cancelled?' cancelled':'')),dest=node('span','dest',t.destination);
    let label=cancelled?(t.kind==='skipped'?'Arrêt non desservi':'Course supprimée'):live?'Prévision réseau':'Horaire théorique';
    if(live && t.time_kind==='arrival')label+=' · arrivée';
    if(live && t.prediction_source)label+=' · '+t.prediction_source;
    if(t.reservation_required)label+=' · réservation';
    dest.append(node('small',live?'live-label':'',label));
    const value=t.expected_at || t.scheduled_at || new Date(t.timestamp*1000).toISOString();
    const clock=node('span','time',cancelled?'Supprimé':hour(value));
    if(live && t.scheduled_at && t.delay_seconds!==null && t.delay_seconds!==undefined && Math.abs(t.delay_seconds)>=30){const mins=Math.round(t.delay_seconds/60);clock.append(node('small','', 'prévu '+hour(t.scheduled_at)+' · '+(mins>0?'+':'')+mins+' min'));}
    else clock.append(node('small','',new Date(value).toLocaleDateString('fr-FR',{day:'2-digit',month:'2-digit',timeZone:'Europe/Paris'})));
    if(live && t.uncertainty>0)dest.append(node('small','','Prévision à ±'+Math.ceil(t.uncertainty/60)+' min'));
    if(!t.source_only && !offerKey(t.route) && !cancelled && Math.abs(t.timestamp-Date.now()/1000)<3600){
      const onBoard=node('button','text-button','Je suis à bord');
      onBoard.onclick=()=>openObservation(t);
      const observed=node('small','muted','');observed.dataset.observedTrip=t.trip;dest.append(onBoard,observed);
    }
    row.append(lineBadge(t),dest,clock);list.append(row);
  }
  refreshPassengers();
  if(times.items.length)list.append(node('p','source-note','Dernière consultation : '+hour(Date.now())+' · actualisation automatique'));
}
const tbmNetwork = 'BORDEAUX_METROPOLE:Operator:TBM';
const metroSource = 'SAEIV · Bordeaux Métropole';
const metroCache = new Map();

async function metroRows(dataset, fields, ttl) {
  const cached = metroCache.get(dataset);
  if (cached && Date.now() < cached.until) return cached.request;
  const url = new URL('https://opendata.bordeaux-metropole.fr/api/explore/v2.1/catalog/datasets/' + dataset + '/exports/json');
  url.searchParams.set('select', fields);
  const request = fetch(url, {signal: AbortSignal.timeout(8000)}).then(async response => {
    if (!response.ok) throw Error('Source métropolitaine indisponible');
    const data = await response.json();
    if (!Array.isArray(data)) throw Error('Réponse SAEIV inattendue');
    return data;
  });
  request.catch(() => {
    if (metroCache.get(dataset)?.request === request) metroCache.delete(dataset);
  });
  metroCache.set(dataset, {request, until: Date.now() + ttl});
  return request;
}

async function metroPositions(routeFilter, routes) {
  const [positions, lines] = await Promise.all([
    metroRows('sv_vehic_p', 'gid,localise,geo_point_2d,mdate,vehicule,rs_sv_ligne_a,terminus,vitesse', 30000),
    metroRows('sv_ligne_a', 'bm_gid,bm_ident,bm_libelle', 3600000).catch(() => [])
  ]);
  const lineByGid = new Map(lines.map(line => [line.bm_gid, line]));
  const routeById = new Map(routes.filter(r => r.agency === tbmNetwork).map(r => [r.id, r]));
  const now = Date.now() / 1000;
  const vehicles = [];
  let expired = 0;
  for (const row of positions) {
    const {lat, lon} = row.geo_point_2d || {};
    if (Number(row.localise) !== 1 || !Number.isInteger(row.gid) ||
        !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) continue;
    const line = lineByGid.get(row.rs_sv_ligne_a);
    const routeId = line?.bm_ident != null ? 'BORDEAUX_METROPOLE:Line:' + line.bm_ident : null;
    if (routeFilter && routeId !== routeFilter) continue;
    const timestamp = Date.parse(row.mdate) / 1000;
    const age = now - timestamp;
    if (!Number.isFinite(age) || age < -60) continue;
    if (age > 900) { expired++; continue; }
    const route = routeById.get(routeId);
    vehicles.push({
      id: 'saeiv:' + row.gid, network: tbmNetwork, vehicle_label: String(row.gid),
      line: route?.name || line?.bm_libelle || '?', route: routeId, color: route?.color,
      mode: route?.mode ?? (row.vehicule?.startsWith('TRAM') ? 0 : row.vehicule === 'BUS' ? 3 : null),
      lat, lon, timestamp, destination: row.terminus,
      speed: Number.isFinite(row.vitesse) && row.vitesse >= 0 ? row.vitesse / 3.6 : null,
      bearing: null, delayed: age > 120, position_source: metroSource
    });
  }
  return {vehicles, expired};
}

let liveView;
function vehicleKey(vehicle) {
  if (vehicle.network === tbmNetwork) {
    const match = /^(?:saeiv:|tbm:ineo-(?:bus|tram):)(\d+)$/.exec(vehicle.id);
    if (match) return 'tbm:' + match[1];
  }
  return vehicle.id;
}

function readRegionalPositions(view) {
  const bounds = map.getBounds();
  const feeds = regionalFeeds.filter(feed => !feed.onlyTimes && (view.network ? includesNetwork(feed,view.network) : bounds.intersects(feed.bounds)));
  const visible = new Set(feeds.map(feed => feed.id));
  for (const id of view.regional.keys()) if (!visible.has(id)) view.regional.delete(id);
  for (const feed of feeds) {
    const request = readRegionalFeed(feed, !view.network);
    const previous = view.regional.get(feed.id);
    if (previous?.request === request) continue;
    const record = {request, vehicles: previous?.vehicles || [], status: 'loading'};
    view.regional.set(feed.id, record);
    const current = () => liveView === view && view.regional.get(feed.id) === record;
    request.then(rows => {
      if (!current()) return;
      record.vehicles = rows.filter(v=>!view.network || v.network===view.network || v.operator_network===view.network).map(v => {
        if(v.operator_network && (view.network===v.operator_network || !view.network))v={...v,network:v.operator_network};

        const route = localRouteForPosition(v, state.routes);
        return {...v, route: route?.id || (offerKey(v.network)?v.offer_route:null), color: route?.color || v.color};
      }).filter(v => !view.route || v.route === view.route);
      record.status = 'ok';
      renderLive();
    }, () => {
      if (!current()) return;
      record.status = 'error';
      renderLive();
    });
  }
}

let estimateWorker, estimateId=0;
function requestEstimates(view){
  const n=view.network, source=estimateSources[n];
  if(!state.live||!source||view.estimatesPending||Date.now()<(view.estimatesNext||0))return;
  const hasGPS=[...view.primary,...view.metro,...[...view.regional.values()].flatMap(r=>r.vehicles)]
    .some(v=>Date.now()/1000-v.timestamp<=900);
  if(hasGPS){view.estimated=[];return;}
  if(!estimateWorker){
    estimateWorker=new Worker('/estimate-worker.js');
    estimateWorker.onmessage=({data})=>{
      const active=liveView;if(!active||data.id!==active.estimateId)return;
      active.estimatesPending=false;active.estimated=data.vehicles||[];active.estimateError=!!data.error;
      renderLive();
    };
    estimateWorker.onerror=()=>{
      estimateWorker?.terminate();estimateWorker=null;
      if(liveView){liveView.estimatesPending=false;liveView.estimateError=true;renderLive();}
    };
  }
  view.estimateId=++estimateId;view.estimatesPending=true;view.estimatesNext=Date.now()+25000;
  estimateWorker.postMessage({...source,id:view.estimateId,network:n,route:view.route,
    bounds:source.exactRoutes?[42.77,-1.92,47.18,2.64]:null,
    routes:state.routes.filter(r=>r.agency===n).map(({id,name,color})=>({id,name,color}))});
}

function renderLive() {
  const view = liveView;
  if (!state.live || !view || view.network !== state.network || view.route !== state.route) {
    vehicleLayer.clearLayers();
    return;
  }
  const vehicles = new Map();
  const regional = [...view.regional.entries()].filter(([id])=>{const alt=regionalFeeds.find(f=>f.id===id)?.fallback;return !alt || !view.regional.get(alt)?.vehicles.length;}).map(([,s])=>s);
  for (const candidate of [...view.primary, ...view.metro, ...regional.flatMap(s => s.vehicles)]) {
    const key = vehicleKey(candidate);
    const previous = vehicles.get(key);
    if (!previous || candidate.timestamp > previous.timestamp) vehicles.set(key, candidate);
  }
  let delayed = 0;
  const now = Date.now() / 1000;
  vehicleLayer.clearLayers();
  const b=map.getBounds();let total=0;for(const candidate of vehicles.values()){
    const age = now - candidate.timestamp;
    if (!Number.isFinite(age) || age < -60 || age > 900) continue;
    const v = {...candidate, delayed: age > 120};
    total++;if(v.delayed)delayed++;if(!b.contains([v.lat,v.lon]))continue;
    const content=node('div','vehicle-pin');content.style.background=color(v.color);content.style.color=foreground(v.color);
    const hasBearing=v.bearing!==null && v.bearing!==undefined && Number.isFinite(Number(v.bearing));
    const direction=node('span','vehicle-direction',hasBearing?'▲':'');
    if(hasBearing)direction.style.transform='rotate('+Number(v.bearing)+'deg)';
    if(v.delayed){content.style.opacity='0.7';content.style.borderStyle='dashed';}
    const label=node('span','vehicle-line',v.line || '?');content.append(direction,label);
    const directionText=bearingLabel(v.bearing),vehicleTitle='Ligne '+(v.line || '?')+(hasBearing?' · cap '+directionText:'')+(v.delayed?' · dernière position connue':'');
    const marker=L.marker([v.lat,v.lon],{icon:L.divIcon({className:'',html:content,iconSize:[38,38],iconAnchor:[19,19]}),title:vehicleTitle});marker.bindTooltip(node('span','',vehicleTitle+' · '+hour(v.timestamp*1000)));marker.on('click',()=>showVehicle(v));marker.addTo(vehicleLayer);
  }
  let estimatedCount=0;
  if(!total){
    for(const v of view.estimated||[]){
      if(now-v.timestamp>65||!b.contains([v.lat,v.lon]))continue;
      estimatedCount++;
      const pin=node('div','vehicle-pin estimate-pin','≈ '+v.line);
      const title='Ligne '+v.line+' · position estimée · '+(v.adjusted?'prévisions temps réel':'horaire théorique');
      L.marker([v.lat,v.lon],{icon:L.divIcon({className:'',html:pin,iconSize:[42,38],iconAnchor:[21,19]}),title})
        .bindTooltip(node('span','',title)).on('click',()=>showVehicle(v)).addTo(vehicleLayer);
    }
  }
  const counts = [];
  if(estimatedCount)counts.push(estimatedCount+' position'+(estimatedCount>1?'s estimées':' estimée')+' dans la vue');
  else if(!total && view.estimatesPending)counts.push('Calcul des positions estimées…');
  else if(!total && view.estimateError)counts.push('Estimations indisponibles');
  else if(!total && view.estimated && !view.estimatesPending)counts.push('Aucune course estimée dans cette vue');

  if (total > delayed) counts.push((total - delayed) + ' en direct');
  if (delayed) counts.push(delayed + ' en différé (2 à 15 min)');
  if (!counts.length && !total && regional.length && view.network && regional.some(s => s.status === 'ok')) counts.push('Flux reçu · aucune position récente pour cette sélection');
  else if (!counts.length && !total && offerKey(view.network)) counts.push(regional.some(s => s.status === 'error') ? 'Flux de positions indisponible' : 'Connexion au flux de positions…');
  else if (!counts.length && !total && view.message) counts.push(view.message);
  if (view.interrupted || regional.some(s => s.status === 'error')) counts.push('Actualisation partielle · nouvel essai automatique');
  $('live-status').textContent = counts.join(' · ') || 'Actualisation des positions…';
}

async function loadLive() {
  if (!state.live) {
    liveView = null;
    vehicleLayer.clearLayers();
    $('live-status').textContent = 'Positions des véhicules masquées';
    return;
  }
  const {network, route} = state;
  if (!liveView || liveView.network !== network || liveView.route !== route) {
    if(estimateWorker && liveView?.network!==network){estimateWorker.terminate();estimateWorker=null;}
    liveView = {network, route, primary: [], metro: [], regional: new Map(), message: '', loading: false};
    renderLive();
  }
  const view = liveView;
  readRegionalPositions(view);
  if (offerKey(network)) { requestEstimates(view);renderLive(); return; }
  if (view.loading) return;
  view.loading = true;
  view.interrupted = false;
  const isCurrent = () => liveView === view && state.live && state.network === network && state.route === route;
  const primary = api('/api/live', {network, route}).then(data => {
    if (!isCurrent()) return;
    if (!Array.isArray(data.vehicles)) throw Error('Positions illisibles.');
    const failed = new Set((data.sources || []).filter(s => !['ok','select_line'].includes(s.status)).map(s => s.network_id));
    const retained = view.primary.filter(v => failed.has(v.network) && Date.now()/1000-v.timestamp <= 900);
    view.primary = [...retained, ...data.vehicles.filter(v => !route || v.route === route)];
    state.liveSources = data.sources;
    view.interrupted ||= failed.size > 0;
    view.message = data.sources?.some(s => s.status === 'select_line') ? 'Sélectionnez une ligne pour les positions SIRI' :
      data.status === 'not_configured' && network===charenteMaritimeCars ? 'Positions sur la carte Hubup · accès depuis la liste des lignes' :
      data.status === 'not_configured' ? 'Positions non connectées pour ce réseau' : 'Aucune position récente reçue';
    renderLive();
  });
  const metro = (!network || network === tbmNetwork) && metroPositions(route, state.routes).then(data => {
    if (!isCurrent()) return;
    view.metro = data.vehicles;
    view.expired = data.expired;
    renderLive();
  });
  const results = await Promise.allSettled([primary, metro]);
  view.loading = false;
  if (!isCurrent()) return;
  requestEstimates(view);
  view.interrupted ||= results.some(r => r.status === 'rejected');
  if (view.expired && network === tbmNetwork) view.message = 'Derniers relevés TBM disponibles il y a plus de 15 min';
  renderLive();
}

async function loadBikes() {
  const serial=++bikesSerial;bikeLayer.clearLayers();if(!state.bikes || offerKey(state.network))return;
  try {const d=await api('/api/bikes',{network:state.network});if(serial!==bikesSerial || !state.bikes)return;
    state.bikeSources=d.sources;
    for(const s of d.stations){const m=L.marker([s.lat,s.lon],{icon:L.divIcon({className:'bike-pin',html:String(s.bikes ?? '?'),iconSize:[27,27]}),title:s.name});m.on('click',()=>{state.selection++;state.stop=null;showDetails('');const box=$('details-body');box.append(node('p','label',s.system),node('h2','',s.name));const numbers=node('div','bike-numbers');for(const [v,label] of [[s.bikes,'vélos disponibles'],[s.docks,'places libres']]){const n=node('div','');n.append(node('strong','',v===null?'?':String(v)),node('span','',label));numbers.append(n);}box.append(numbers,node('p','',s.available?'Station en service · état relevé à '+hour(s.timestamp*1000):'Station indisponible ou données trop anciennes.'));});m.addTo(bikeLayer);}
    if(d.status!=='ok')toast(d.message || 'Certaines disponibilités vélo sont indisponibles.');
  }catch(e){if(serial===bikesSerial)toast(e.message);}
}
async function showAlerts() {
  const serial=++state.selection;state.stop=null;showDetails('Chargement des perturbations…');
  if(offerKey(state.network)){showDetails('Aucun flux de perturbations connecté pour ce réseau.');return;}
  try {const d=await api('/api/alerts',{network:state.network});if(serial!==state.selection)return;const box=$('details-body');box.replaceChildren(node('p','label','INFORMATION TRAFIC'),node('h2','','Perturbations'));
    if(d.status!=='ok')box.append(node('p','warning',d.message || 'Couverture partielle ou flux indisponible.'));
    if(!d.items.length)box.append(node('p','',d.status==='ok'?'Aucune alerte active publiée par les flux connectés.':'Les perturbations de ce réseau ne peuvent pas être confirmées.'));
    for(const a of d.items){const el=node('article','alert-item');if(a.network==='SNCF:Rail')el.append(node('small','muted','SNCF Voyageurs · France entière'));el.append(node('strong','',a.title),node('p','',a.description));box.append(el);}
    box.append(node('p','muted','Seules les alertes des connecteurs actifs sont affichées. L’absence d’alerte ne garantit pas un trafic normal sur toute la région.'));$('details').scrollTop=0;
  }catch(e){if(serial===state.selection)showDetails(e.message);}
}
function hubupRoute(route){
  if(route?.agency===charenteMaritimeCars){
    const line=maritimePassengerLines[route.name];
    if(line)return {network:charenteMaritimeMap,path:line.path};
  }
  return null;
}
function openPartnerMap(name,path='routes',title=name){
  const id=hubupMaps[name];
  if(!id)return;
  const url='https://livemap.v2.hubup.cloud/network/'+id+'/'+path,frame=document.createElement('iframe');
  frame.title='Hubup · '+title;frame.referrerPolicy='no-referrer';frame.src=url;
  $('partner-frame').replaceChildren(frame);$('partner-map-title').textContent=title+' · Hubup';
  $('partner-link').href=url;$('partner-map').showModal();
}
$('partner-close').onclick=()=>$('partner-map').close();
$('partner-map').addEventListener('close',()=>$('partner-frame').replaceChildren());
function partnerButton(name){
  const button=node('button','text-button',name+' · Hubup');button.type='button';button.onclick=()=>openPartnerMap(name);return button;
}
function renderPartnerMaps(id){
  const names=hubupByNetwork[(id || '').split(':')[0]] || [];
  const nav=$('partner-maps');nav.replaceChildren(...names.map(partnerButton));nav.hidden=!names.length;
}
function showCoverage() {
  const box=$('coverage-body');box.replaceChildren(node('p','','La carte rassemble l’offre de Nouvelle-Aquitaine Mobilités et les catalogues GTFS complémentaires des exploitants. Les itinéraires adresse-à-adresse sont calculés séparément par Transitous/MOTIS : leur couverture dépend des flux intégrés à ce service.'));
  box.append(node('p','','Le temps réel propre à Traverse est superposé seulement lorsque les courses et arrêts Transitous peuvent être reliés sans ambiguïté aux données GTFS importées. Cela complète l’affichage du trajet ; les horaires théoriques fournis par Transitous restent la base du calcul.'));
  const extraList=node('ul','');
  for(const feed of regionalFeeds.filter(f=>!f.fallback && f.id!=='niort-tu')){
    const row=node('li',''), link=node('a','',feed.licence ? feed.producer+' · '+(feed.licence==='lov2'?'Licence Ouverte 2.0':'ODbL') : 'Flux public · '+feed.producer), focus=node('button','text-button',feed.name);
    link.href=feed.source;link.target='_blank';link.rel='noopener noreferrer';
    focus.onclick=()=>{$('coverage').close();chooseNetwork(feed.network);};
    row.append(focus,' · ',link);extraList.append(row);
  }
  box.append(node('h3','','Sources complémentaires de positions et de passages'),extraList);
  const partner=node('details',''),links=node('ul','');
  partner.append(node('summary','','Cartes publiques Hubup'));
  for(const name of Object.keys(hubupMaps)){
    const li=node('li','');li.append(partnerButton(name));links.append(li);
  }
  partner.append(node('p','','Accès aux cartes des exploitants. Seuls les flux raccordés à Traverse alimentent directement cette carte.'),links);box.append(partner);
  const table=node('table','coverage-table'),head=node('thead',''),tr=node('tr','');for(const label of ['Réseau','Carte','Horaires','Positions','Trafic','Vélos'])tr.append(node('th','',label));head.append(tr);table.append(head);const tbody=node('tbody','');
  for(const n of state.networks){const row=node('tr','');for(const [text,cls] of [[n.name,''],['Disponible','yes'],[(n.predictions_configured || regionalFeeds.some(f=>!f.onlyPositions && includesNetwork(f,n.id)))?'Théorique + connecteur temps réel':state.meta.schedules?'Théoriques':'Non installés',state.meta.schedules?'yes':'no'],[(n.positions_configured || regionalFeeds.some(f=>!f.onlyTimes && includesNetwork(f,n.id)))?'Connecté':n.positions_siri?'Sur une ligne':estimateSources[n.id]?'Estimations horaires':'—',n.positions_configured||n.positions_siri||regionalFeeds.some(f=>!f.onlyTimes && includesNetwork(f,n.id))?'yes':'no'],[n.alerts_configured?'Connecteur':'—',n.alerts_configured?'yes':'no'],[n.bikes_configured?'Connecté':'—',n.bikes_configured?'yes':'no']])row.append(node('td',cls,text));tbody.append(row);}table.append(tbody);const wrap=node('div','table-wrap');wrap.append(table);box.append(wrap);
  box.append(node('p','','Un connecteur n’assure pas une couverture complète : il peut ne recevoir aucune donnée à cette heure, être limité par un quota ou rencontrer une indisponibilité. Les réponses trop anciennes ne sont pas affichées comme actuelles.'));
  box.append(node('p','','Import du '+new Date(state.meta.imported_at).toLocaleString('fr-FR',{timeZone:'Europe/Paris'})+' · données régionales sous ODbL et conditions du producteur.'));
  const a=node('a','','Consulter la source et sa licence');a.href=state.meta.source;a.target='_blank';a.rel='noopener';box.append(a);
  const transitous=node('a','',' Sources et licences Transitous');transitous.href='https://transitous.org/sources/';transitous.target='_blank';transitous.rel='noopener noreferrer';box.append(node('p',''),transitous);
  const netex=node('a','',' Télécharger les horaires SNCF au format NeTEx');netex.href='https://eu.ftp.opendatasoft.com/sncf/plandata/export-opendata-sncf-netex.zip';netex.target='_blank';netex.rel='noopener';box.append(node('p','',''),netex);$('coverage').showModal();
}
$('search').addEventListener('input',()=>{clearTimeout(renderResults.timer);state.query=$('search').value.trim();renderResults.timer=setTimeout(renderResults,220);});
$('network').onchange=()=>chooseNetwork($('network').value);
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>setTab(b.dataset.tab));
$('region-button').onclick=()=>{state.query='';$('search').value='';setTab('networks');chooseNetwork('');};
$('live-button').onclick=()=>{state.live=!state.live;$('live-button').classList.toggle('active',state.live);$('live-button').setAttribute('aria-pressed',String(state.live));loadLive();};
$('bikes-button').onclick=()=>{state.bikes=!state.bikes;$('bikes-button').classList.toggle('active',state.bikes);$('bikes-button').setAttribute('aria-pressed',String(state.bikes));loadBikes();};
$('alerts-button').onclick=showAlerts;
$('close-details').onclick=()=>{state.selection++;state.stop=null;$('details').hidden=true;selectionLayer.clearLayers();};
$('coverage-button').onclick=showCoverage;$('close-coverage').onclick=()=>$('coverage').close();
$('locate-button').onclick=()=>$('now-open').click();
document.addEventListener('keydown',e=>{if(e.key==='/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)){e.preventDefault();$('search').focus();}if(e.key==='Escape'){$('details').hidden=true;state.selection++;}});
map.on('moveend',()=>{clearTimeout(loadStops.timer);loadStops.timer=setTimeout(loadStops,180);if(liveView && !liveView.network && state.live)readRegionalPositions(liveView);renderLive();});
setInterval(()=>{$('clock').textContent=hour(Date.now());if(!document.hidden){loadNetworks();if(state.live)loadLive();if(state.bikes)loadBikes();if(state.stop && refreshDepartures)refreshDepartures();}},30000);
let catalogLoading = false;
async function loadNetworks(){
  if (catalogLoading || state.networks.length) return;
  catalogLoading = true;
  try{const d=await api('/api/networks');state.networks=d.items;state.meta=d.data;for(const n of d.items){const o=node('option','',n.name);o.value=n.id;$('network').append(o);}$('stats').textContent=fmt.format(d.items.length)+' réseaux et catalogues avec horaires · '+fmt.format(d.items.reduce((s,n)=>s+n.routes,0))+' lignes';renderResults();renderNetworkMarkers();loadLive();}catch(e){empty(e.message);$('stats').textContent='Données indisponibles';$('live-status').textContent='Connexion au service requise';}finally{catalogLoading=false;}}
loadNetworks();
window.addEventListener('online',()=>{loadNetworks();loadLive();});

const planner = $('planner');
const chosen = {};
$('plan-open').onclick = () => planner.showModal();
$('plan-close').onclick = () => planner.close();
let journeyRequest = 0;
let journeySort = 'recommended';
function journeyMetrics(itinerary) {
  const legs=itinerary.legs||[], rides=legs.filter(leg=>!['WALK','FOOT'].includes(leg.mode)&&leg.tripId);
  const walking=legs.filter(leg=>['WALK','FOOT'].includes(leg.mode)).reduce((sum,leg)=>sum+Math.max(0,Number(leg.duration)||0),0);
  const duration=Number.isFinite(Number(itinerary.duration))?Number(itinerary.duration):Math.max(0,(new Date(itinerary.endTime)-new Date(itinerary.startTime))/1000);
  return {duration:Number.isFinite(duration)?duration:Infinity,walking,changes:Math.max(0,rides.length-1),realtime:legs.some(leg=>['from','to'].some(end=>leg.traverseRealtime?.[end]?.kind==='realtime'))};
}
function sortJourneyCards(host,sort) {
  const cards=[...host.children];
  const keys=sort==='walking'?['walking','duration','changes']:sort==='changes'?['changes','duration','walking']:['duration','changes','walking'];
  cards.sort((a,b)=>{for(const key of keys){const delta=Number(a.dataset[key])-Number(b.dataset[key]);if(delta)return delta;}return Number(a.dataset.original)-Number(b.dataset.original);});
  cards.forEach(card=>host.append(card));
}
function journeySortToolbar(host) {
  journeySort='recommended';const toolbar=node('div','journey-sort');
  for(const [sort,label] of [['recommended','Conseillé'],['fastest','Plus rapide'],['walking','Moins de marche'],['changes','Moins de changements']]){
    const button=node('button','journey-sort-button'+(sort==='recommended'?' active':''),label);button.type='button';button.dataset.sort=sort;button.setAttribute('aria-pressed',String(sort==='recommended'));
    button.onclick=()=>{journeySort=sort;toolbar.querySelectorAll('button').forEach(item=>{const active=item.dataset.sort===sort;item.classList.toggle('active',active);item.setAttribute('aria-pressed',String(active));});sortJourneyCards(host,sort);};toolbar.append(button);
  }
  return toolbar;
}
function decodePolyline(encoded, precision=5) {
  let index=0,lat=0,lon=0;const points=[];
  const component=()=>{let value=0,shift=0,byte;do{if(index>=encoded.length)return null;byte=encoded.charCodeAt(index++)-63;value|=(byte&31)<<shift;shift+=5;}while(byte>=32);return (value&1)?~(value>>1):(value>>1);};
  const scale=10**(-precision);
  while(index<encoded.length){const dLat=component(),dLon=component();if(dLat===null||dLon===null)break;lat+=dLat;lon+=dLon;points.push([lat*scale,lon*scale]);}
  return points;
}
const cancelSuggestions = {};
function setJourneyStop(side,id,label) {
  cancelSuggestions[side]();
  chosen[side]=id;
  $('plan-'+side).value=label;
  journeyRequest++;
  $('plan-result').replaceChildren();
}
$('plan-swap').onclick=()=>{
  if($('plan-address').checked){
    const from=$('plan-from').value;
    $('plan-from').value=$('plan-to').value;
    $('plan-to').value=from;
    journeyRequest++;
    $('plan-result').replaceChildren();
    return;
  }
  const from={id:chosen.from,label:$('plan-from').value};
  setJourneyStop('from',chosen.to,$('plan-to').value);
  setJourneyStop('to',from.id,from.label);
};
$('plan-time').oninput=()=>{journeyRequest++;$('plan-result').replaceChildren();};
$('plan-address').onchange=()=>{
  journeyRequest++;
  for(const side of ['from','to']){chosen[side]=null;cancelSuggestions[side]?.();}
  $('plan-result').replaceChildren();
};
for (const side of ['from','to']) {
  const input = $('plan-'+side), options = $(side+'-options');
  let revision = 0, timer;
  cancelSuggestions[side]=()=>{revision++;clearTimeout(timer);options.replaceChildren();};
  input.oninput = () => {
    const current = ++revision;
    journeyRequest++;
    chosen[side] = null;
    options.replaceChildren();
    $('plan-result').replaceChildren();
    clearTimeout(timer);
    if($('plan-address').checked)return;
    if (input.value.trim().length < 2) return;
    timer = setTimeout(async () => {
      try {
        const data = await api('/api/stops',{q:input.value.trim(),limit:12});
        if (current !== revision) return;
        if (!data.items.length) options.textContent='Aucun arrêt trouvé.';
        for (const stop of data.items) {
          const button=node('button','text-button',stop.name+' · '+(stop.id.startsWith('StopPoint:OCE')?stop.id.slice(13).split('-')[0]:stop.id.split(':').pop()));
          button.type='button';
          button.onclick=()=>setJourneyStop(side,stop.id,button.textContent);
          options.append(button);
        }
      } catch(e) {if(current===revision) options.textContent=e.message;}
    },200);
  };
}
$('plan-form').onsubmit = async event => {
  event.preventDefault();
  const result=$('plan-result'), request=++journeyRequest;journeyLayer.clearLayers();
  const addressMode=$('plan-address').checked;
  if(addressMode && (!$('plan-from').value.trim() || !$('plan-to').value.trim())){result.textContent='Saisis une adresse de départ et une adresse d’arrivée.';return;}
  if(!addressMode && (!chosen.from || !chosen.to)){result.textContent='Sélectionne un arrêt dans chaque liste.';return;}
  result.textContent='Recherche en cours…';
  try {
    const time=$('plan-time').value;
    const at=time?new Date(time).toISOString():'';
    const useCoordinates=addressMode || offerKey(chosen.from) || offerKey(chosen.to);
    const [origin,destination]=addressMode?await Promise.all([
      geocodeAddress($('plan-from').value.trim()),geocodeAddress($('plan-to').value.trim())
    ]):useCoordinates?await Promise.all([chosen.from,chosen.to].map(async id=>(await api('/api/stop',{id})).stop)):[null,null];
    if(request!==journeyRequest)return;
    if($('plan-mode').value==='bike'){
      const params=useCoordinates?{fromLat:origin.lat,fromLon:origin.lon,toLat:destination.lat,toLon:destination.lon,at}:{...chosen,at};
      const bike=await api('/api/bike-plan',params);
      if(request!==journeyRequest)return;
      journeyLayer.clearLayers();
      result.replaceChildren(node('h3','',bike.items.length?('Vélo + transports · '+(bike.provider || 'OpenTripPlanner')):bike.message||'Aucun itinéraire trouvé.'));
      const bikeOptions=node('div','journey-options');if(bike.items.length)result.append(journeySortToolbar(bikeOptions),bikeOptions);
      const rankedBike=bike.items.map((itinerary,index)=>({itinerary,index,metrics:journeyMetrics(itinerary)})).sort((a,b)=>a.metrics.duration-b.metrics.duration||a.metrics.changes-b.metrics.changes||a.metrics.walking-b.metrics.walking);
      for(const {itinerary,index,metrics} of rankedBike){
        const card=node('article','journey-card');
        card.dataset.duration=String(metrics.duration);card.dataset.walking=String(metrics.walking);card.dataset.changes=String(metrics.changes);card.dataset.original=String(index);
        const total=Number.isFinite(metrics.duration)?' · '+Math.round(metrics.duration/60)+' min':'';
        card.append(node('h4','',`Option ${index+1} · ${hour(itinerary.startTime)} → ${hour(itinerary.endTime)}${total}`));
        const metricBadges=node('div','journey-metrics');metricBadges.append(node('span','journey-chip',Math.round(metrics.walking/60)+' min à pied'),node('span','journey-chip',metrics.changes===0?'Sans changement':metrics.changes+' changement'+(metrics.changes>1?'s':'')));card.append(metricBadges);
        for(const leg of itinerary.legs)card.append(node('p','',hour(leg.startTime)+' → '+hour(leg.endTime)+' · '+({BICYCLE:'Vélo',WALK:'Marche',RAIL:'Train',BUS:'Bus',TRAM:'Tramway',SUBWAY:'Métro'}[leg.mode]||leg.mode)+' '+(leg.route?.shortName||'')+' · '+leg.from.name+' → '+leg.to.name));
        const draw=node('button','secondary journey-map','Voir sur la carte');draw.type='button';draw.onclick=()=>{
          journeyLayer.clearLayers();const bounds=[];
          for(const leg of itinerary.legs){const points=decodePolyline(leg.legGeometry?.points||'',Number(leg.legGeometry?.precision)||5);if(points.length<2)continue;
            const stroke=leg.mode==='BICYCLE'?'#08a5d1':leg.mode==='WALK'?'#77828c':color(leg.route?.color||'322475');
            const line=L.polyline(points,{color:stroke,weight:leg.mode==='WALK'?4:6,opacity:.92,dashArray:leg.mode==='WALK'?'7 8':null,lineCap:'round',lineJoin:'round'}).addTo(journeyLayer);
            line.bindTooltip(node('span','',({BICYCLE:'Vélo',WALK:'Marche',RAIL:'Train',BUS:'Bus',TRAM:'Tramway',SUBWAY:'Métro'}[leg.mode]||leg.mode)+(leg.route?.shortName?' · '+leg.route.shortName:'')));
            bounds.push(...points);
          }
          if(bounds.length)map.fitBounds(L.latLngBounds(bounds),{padding:[65,65],maxZoom:15});else toast('Le moteur n’a pas fourni le tracé de cet itinéraire.');
        };card.append(draw);
        bikeOptions.append(card);
      }
      return;
    }
    const data=await api('/api/transitous-plan',useCoordinates
      ?{fromLat:origin.lat,fromLon:origin.lon,toLat:destination.lat,toLon:destination.lon,at}
      :{...chosen,at});
    if(request!==journeyRequest)return;
    result.replaceChildren(node('h3','',data.items.length?'Itinéraires · Transitous':data.message));
    if(addressMode){result.append(node('p','muted','Départ : '+origin.label+' · Arrivée : '+destination.label));}
    const options=node('div','journey-options');result.append(journeySortToolbar(options),options);
    const ranked=data.items.map((itinerary,index)=>({itinerary,index,metrics:journeyMetrics(itinerary)})).sort((a,b)=>a.metrics.duration-b.metrics.duration||a.metrics.changes-b.metrics.changes||a.metrics.walking-b.metrics.walking);
    for(const {itinerary,index,metrics} of ranked){
      const card=node('article','journey-card');
      const duration=Number.isFinite(metrics.duration)?Math.round(metrics.duration/60):null;
      card.dataset.duration=String(metrics.duration);card.dataset.walking=String(metrics.walking);card.dataset.changes=String(metrics.changes);card.dataset.original=String(index);
      card.append(node('h4','',`Option ${index+1} · ${hour(itinerary.startTime)} → ${hour(itinerary.endTime)}${duration!==null?' · '+duration+' min':''}`));
      const metricsRow=node('div','journey-metrics');metricsRow.append(node('span','journey-chip',Math.round(metrics.walking/60)+' min à pied'),node('span','journey-chip',metrics.changes===0?'Sans changement':metrics.changes+' changement'+(metrics.changes>1?'s':'')));
      if(metrics.realtime)metricsRow.append(node('span','journey-chip live-chip','Temps réel reçu'));card.append(metricsRow);
      const warnings=[];
      for(const leg of itinerary.legs||[]){
        const mode=({WALK:'Marche',FOOT:'Marche',BUS:'Bus',TRAM:'Tramway',SUBWAY:'Métro',SUBURBAN:'Train régional',RAIL:'Train',FERRY:'Bateau',BICYCLE:'Vélo'}[leg.mode]||leg.mode||'Transport');
        const route=leg.route?.shortName||leg.routeShortName||'';
        const headsign=leg.headsign||leg.to?.name||'Destination non renseignée';
        card.append(node('p','',`${hour(leg.startTime)} → ${hour(leg.endTime)} · ${mode}${route?' '+route:''} · vers ${headsign}`));
        const live=leg.traverseRealtime||{};
        for(const [end,label] of [['from','Départ'],['to','Arrivée']]){
          const update=live[end];if(!update)continue;
          const eventLabel=update.time_kind==='arrival'?'arrivée':update.time_kind==='departure'?'départ':label.toLowerCase();
          const message=update.kind==='cancelled'?'Course supprimée selon le flux temps réel':update.kind==='skipped'?'Arrêt non desservi selon le flux temps réel':update.expected_at?`Temps réel · ${eventLabel} à ${hour(update.expected_at)}`:'Information temps réel reçue';
          const delay=Number.isFinite(update.delay_seconds)&&Math.abs(update.delay_seconds)>=60?' · '+(update.delay_seconds>0?'+':'−')+Math.round(Math.abs(update.delay_seconds)/60)+' min':'';
          card.append(node('small',update.kind==='cancelled'||update.kind==='skipped'?'warning':'muted',message+delay));
          if(update.kind==='cancelled')warnings.push('Une course de ce trajet est signalée supprimée.');
          if(update.kind==='skipped')warnings.push('Un arrêt de ce trajet est signalé non desservi.');
        }
        if(leg.tripId&&!live.from&&!live.to){
          const note=live.match_status==='matched'?'Horaire théorique · aucune mise à jour temps réel associée à cette course.':'Horaire théorique · course non rapprochée du référentiel temps réel local.';
          card.append(node('small','muted journey-live',note));
        }
        if(live.vehicle){
          const v=live.vehicle;
          card.append(node('small','muted','Position véhicule reçue '+Math.max(0,Math.round((Date.now()/1000-v.timestamp)/60))+' min auparavant'+(v.bearing!==null&&v.bearing!==undefined?' · cap '+Math.round(v.bearing)+'°':'')));
        }
      }
      for(const warning of itinerary.traverseRealtimeWarnings||[]){
        if(warning.type==='missed_connection')warnings.push('Correspondance probablement manquée d’après les deux horaires temps réel reçus.');
      }
      for(const warning of [...new Set(warnings)])card.append(node('strong','warning',warning));
      const draw=node('button','secondary journey-map','Voir le trajet sur la carte');draw.type='button';draw.onclick=()=>{
        journeyLayer.clearLayers();const bounds=[];
        for(const leg of itinerary.legs||[]){
          const points=decodePolyline(leg.legGeometry?.points||'',Number(leg.legGeometry?.precision)||6);
          if(points.length>=2){
            const stroke=leg.mode==='WALK'||leg.mode==='FOOT'?'#77828c':color(leg.route?.color||'322475');
            const line=L.polyline(points,{color:stroke,weight:leg.mode==='WALK'||leg.mode==='FOOT'?4:6,opacity:.92,dashArray:leg.mode==='WALK'||leg.mode==='FOOT'?'7 8':null,lineCap:'round',lineJoin:'round'}).addTo(journeyLayer);
            line.bindTooltip(node('span','',({WALK:'Marche',FOOT:'Marche',BUS:'Bus',TRAM:'Tramway',SUBWAY:'Métro',SUBURBAN:'Train régional',RAIL:'Train'}[leg.mode]||leg.mode)+(leg.route?.shortName?' · '+leg.route.shortName:'')));
            bounds.push(...points);
          }
          const position=leg.traverseRealtime?.vehicle;
          if(position&&Number.isFinite(position.lat)&&Number.isFinite(position.lon)){
            const arrow=node('span','journey-vehicle-arrow','➤');
            arrow.style.transform='rotate('+Number(position.bearing||0)+'deg)';
            const marker=L.marker([position.lat,position.lon],{icon:L.divIcon({className:'',html:arrow.outerHTML,iconSize:[32,32],iconAnchor:[16,16]})}).addTo(journeyLayer);
            marker.bindTooltip(node('span','',`Véhicule en temps réel${position.line?' · ligne '+position.line:''}`));bounds.push([position.lat,position.lon]);
          }
        }
        if(bounds.length)map.fitBounds(L.latLngBounds(bounds),{padding:[65,65],maxZoom:15});else toast('Aucun tracé cartographique fourni pour cette option.');
      };card.append(draw);options.append(card);
    }
    if(data.items.length){const source=node('a','text-button','Sources des données et attribution Transitous ↗');source.href=data.sources_url||'https://transitous.org/sources/';source.target='_blank';source.rel='noopener noreferrer';result.append(source);}
  } catch(e) {if(request===journeyRequest)result.textContent=e.message;}
};

async function geocodeAddress(address){
  const params=new URLSearchParams({q:address,limit:'1',index:'address',bbox:'-1.92,42.77,2.64,47.18'});
  const response=await fetch('https://data.geopf.fr/geocodage/search?'+params,{headers:{Accept:'application/json'}});
  if(!response.ok)throw Error('Le géocodeur public de l’IGN ne répond pas.');
  const feature=(await response.json()).features?.[0];
  if(!feature)throw Error('Adresse introuvable en Nouvelle-Aquitaine.');
  const [lon,lat]=feature.geometry.coordinates;
  return {lat,lon,label:feature.properties.label};
}

const passengerLayer=L.layerGroup().addTo(map);
let communityVersion=0, selectedCourse=null, activeShare=null;
async function refreshPassengers(){
  const version=++communityVersion;
  try {
    const data=await api('/api/community',{network:state.network});
    if(version!==communityVersion)return;
    passengerLayer.clearLayers();
    if(!state.live)return;
    for(const obs of data.items){
      if(obs.lat===null)continue;
      const marker=L.circleMarker([obs.lat,obs.lon],{radius:8,color:'#64388b',fillOpacity:.85});
      marker.bindPopup(node('p','','Voyageur · ligne '+obs.line+' · '+hour(obs.at*1000)+(obs.level?' · '+obs.level:''))).addTo(passengerLayer);
    }
    for(const badge of document.querySelectorAll('[data-observed-trip]')){
      const latest=data.items.filter(x=>x.trip===badge.dataset.observedTrip && x.level).sort((a,b)=>b.at-a.at)[0];
      badge.textContent=latest?'Voyageur · '+latest.level+' · '+hour(latest.at*1000):'';
    }
  } catch {if(version===communityVersion)passengerLayer.clearLayers();}
}
setInterval(()=>{if(!document.hidden)refreshPassengers();},20000);
function openObservation(course){
  selectedCourse=course;
  $('community-course').textContent='Ligne '+course.line+' vers '+course.destination;
  $('community-status').textContent='Les observations expirent après deux minutes sans mise à jour.';
  $('community-gps').checked=false;
  $('community-dialog').showModal();
}
$('community-close').onclick=()=>$('community-dialog').close();
async function postObservation(record){
  const res=await fetch((window.TRAVERSE_API || '')+'/api/community',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(record)});
  if(!res.ok)throw Error('Observation refusée.');
}
async function endShare(){
  const session=activeShare;
  if(!session)return;
  activeShare=null;
  clearTimeout(session.timer);
  $('community-end').hidden=true;
  try{await postObservation({token:session.token,stop:true});}catch{}
  refreshPassengers();
}
$('community-end').onclick=endShare;
$('community-send').onclick=async()=>{
  const level=$('community-level').value, gps=$('community-gps').checked, trip=selectedCourse.trip;
  if(!level&&!gps){$('community-status').textContent='Choisissez une affluence ou activez la position.';return;}
  await endShare();
  const session={token:Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join(''),end:Date.now()+900000};
  activeShare=session;
  $('community-end').hidden=false;
  $('community-dialog').close();
  async function send(){
    if(activeShare!==session)return;
    if(Date.now()>=session.end){await endShare();return;}
    try{
      const data={token:session.token,trip,level};
      if(gps){
        const position=await new Promise((ok,no)=>navigator.geolocation.getCurrentPosition(ok,no,{timeout:10000,maximumAge:5000}));
        data.lat=Number(position.coords.latitude.toFixed(3));data.lon=Number(position.coords.longitude.toFixed(3));
      }
      if(session!==activeShare)return;
      await postObservation(data);
      if(session!==activeShare){await postObservation({token:session.token,stop:true});return;}
      refreshPassengers();
      session.timer=setTimeout(gps?send:endShare,gps?25000:120000);
    }catch{toast('Partage interrompu. Vérifiez la position ou la connexion.');await endShare();}
  }
  send();
};
function nearbyOptions(serial, message) {
  if (serial !== state.selection) return;
  showDetails(message);
  const retry = node('button','secondary','Réessayer ma position');
  retry.onclick = () => $('now-open').click();
  const centre = node('button','secondary','Chercher autour du centre de la carte');
  centre.onclick = () => {
    const point = map.getCenter();
    nearbyAt(++state.selection, point.lat, point.lng, 'Centre de la carte');
  };
  const search = node('button','text-button','Rechercher un arrêt par son nom');
  search.onclick = () => {
    $('close-details').click();
    setTab('stops');
    $('search').focus();
  };
  $('details-body').append(centre, search, retry);
}

async function nearbyAt(serial, lat, lon, reference) {
  if (serial !== state.selection) return;
  showDetails('Recherche des arrêts proches…');
  try {
      const {items}=await api('/api/nearby',{lat:lat.toFixed(4),lon:lon.toFixed(4)});
      if(serial!==state.selection)return;
      const box=$('details-body');
      box.replaceChildren(node('p','label','À PROXIMITÉ'),node('h2','','Départs à proximité'),node('p','muted','Arrêts dans un rayon de 1,5 km · '+reference));
      if(!items.length){box.append(node('p','', 'Aucun arrêt avec horaire importé dans un rayon de 1,5 km.'),node('p','muted','Élargissez la recherche en choisissant un arrêt sur la carte ou dans l’onglet Arrêts.'));return;}
      const cards=items.map(stop=>{const card=node('article','nearby-stop'),head=node('div','nearby-stop-head'),title=node('button','nearby-stop-name',stop.name);title.type='button';title.onclick=()=>showStop(stop.id);const walk=Math.max(1,Math.round(stop.metres/75)),distance=stop.metres<1000?stop.metres+' m':(stop.metres/1000).toLocaleString('fr-FR',{maximumFractionDigits:1})+' km';head.append(title,node('span','nearby-distance',distance+' · ~'+walk+' min à pied'));card.append(head);const departures=node('div','nearby-departures','Chargement des prochains passages…');card.append(departures);const actions=node('div','nearby-actions');for(const [side,label] of [['from','Partir d’ici'],['to','Aller ici']]){const button=node('button','text-button',label);button.type='button';button.onclick=()=>{$('plan-address').checked=false;setJourneyStop(side,stop.id,stop.name);planner.showModal();$('plan-'+(side==='from'?'to':'from')).focus();};actions.append(button);}card.append(actions);return {stop,card,departures};});
      for(const item of cards)box.append(item.card);
      const departures=await Promise.all(cards.map(({stop})=>api('/api/departures',{id:stop.id}).then(data=>({stop:stop.id,data})).catch(()=>({stop:stop.id,data:null}))));
      if(serial!==state.selection)return;
      for(const {stop:id,data} of departures){const item=cards.find(card=>card.stop.id===id);if(!item)continue;const list=item.departures;list.replaceChildren();if(!data){list.append(node('p','muted','Passages momentanément indisponibles.'));continue;}
        const upcoming=data.items.filter(x=>!['cancelled','skipped'].includes(x.kind)).slice(0,3);
        if(!upcoming.length){list.append(node('p','muted','Aucun passage annoncé prochainement.'));continue;}
        for(const departure of upcoming){const row=node('div','nearby-departure'),line=node('span','nearby-line',departure.line||'—'),destination=node('span','nearby-destination',departure.destination||'Destination non renseignée');const when=departure.expected_at||departure.scheduled_at||new Date(departure.timestamp*1000).toISOString();const minutes=Math.max(0,Math.round((new Date(when).getTime()-Date.now())/60000));const time=node('strong','nearby-time',minutes<1?'À l’instant':minutes+' min');const source=node('small',departure.kind==='realtime'?'live-label':'',departure.kind==='realtime'?'Temps réel':'Horaire théorique');destination.append(source);row.append(line,destination,time);list.append(row);}
      }
  } catch(error) { nearbyOptions(serial, error.message); }
}

$('now-open').onclick=()=>{
  const serial = ++state.selection;
  state.stop = null;
  if (!navigator.geolocation) { nearbyOptions(serial,'Géolocalisation indisponible sur cet appareil.'); return; }
  nearbyOptions(serial,'Recherche de votre position…');
  navigator.geolocation.getCurrentPosition(pos => {
    if (serial !== state.selection) return;
    const {latitude: lat, longitude: lon, accuracy} = pos.coords;
    locationLayer.clearLayers();
    if (Number.isFinite(accuracy)) L.circle([lat,lon],{radius:accuracy,color:'#08a5d1',weight:1,fillColor:'#08a5d1',fillOpacity:.09}).addTo(locationLayer);
    L.circleMarker([lat,lon],{radius:8,color:'#fff',weight:3,fillColor:'#322475',fillOpacity:1}).bindTooltip('Votre position').addTo(locationLayer);
    map.setView([lat,lon],Math.max(14,Math.min(16,map.getZoom())));
    nearbyAt(serial, lat, lon, Number.isFinite(accuracy) ? 'Précision annoncée ±'+Math.round(accuracy)+' m' : 'Position de votre appareil');
  }, error => {
    const text = error.code === 1 ? 'Accès à votre position refusé par le navigateur.' :
      error.code === 3 ? 'Votre appareil n’a pas fourni sa position à temps.' : 'Votre appareil ne peut pas déterminer sa position.';
    nearbyOptions(serial, text);
  }, {timeout:18000,maximumAge:60000,enableHighAccuracy:false});
};
