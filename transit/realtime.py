"""Connecteurs GTFS-RT configurables. Jamais de positions simulées."""
from concurrent.futures import ThreadPoolExecutor
import json
import logging
from pathlib import Path
from threading import Lock
import time
import urllib.request

LOG = logging.getLogger(__name__)


def translated(value):
    translations = list(value.translation)
    return next((t.text for t in translations if t.language.startswith('fr')), translations[0].text if translations else '')


def decode_alerts(data, source, route_index, now=None):
    from google.transit import gtfs_realtime_pb2
    feed=gtfs_realtime_pb2.FeedMessage()
    feed.ParseFromString(data)
    if feed.header.incrementality == 1:
        raise ValueError('Flux différentiel non pris en charge')
    now = now or time.time()
    stamp = feed.header.timestamp if feed.header.HasField('timestamp') else None
    if not stamp or now-stamp>300 or stamp-now>60:
        return {'status':'stale','items':[],'message':'Le flux de perturbations est trop ancien.'}
    items=[]
    for e in feed.entity:
        if not e.HasField('alert'):
            continue
        a=e.alert
        if a.active_period and not any((not p.HasField('start') or p.start<=now) and (not p.HasField('end') or now<p.end) for p in a.active_period):
            continue
        items.append({'id':source['id']+':'+e.id,'network':source['network_id'],'title':translated(a.header_text),'description':translated(a.description_text)})
    return {'status':'ok','items':items,'timestamp':stamp}


def decode_vehicles(data, source, route_index, now=None):
    from google.transit import gtfs_realtime_pb2
    feed = gtfs_realtime_pb2.FeedMessage()
    feed.ParseFromString(data)
    now = now or time.time()
    if feed.header.incrementality == 1:
        raise ValueError('Les flux différentiels nécessitent un collecteur persistant')
    feed_stamp = feed.header.timestamp if feed.header.HasField('timestamp') else None
    vehicles, outdated = [], 0
    for e in feed.entity:
        if not e.HasField('vehicle') or not e.vehicle.HasField('position'):
            continue
        v = e.vehicle
        if not v.position.HasField('latitude') or not v.position.HasField('longitude'):
            continue
        lat,lon = v.position.latitude,v.position.longitude
        if not -90<=lat<=90 or not -180<=lon<=180:
            continue
        stamp = v.timestamp if v.HasField('timestamp') else feed_stamp
        if not stamp or now-stamp>120 or stamp-now>60:
            outdated += 1
            continue
        # Préfixe explicitement configuré, puis vérification dans le référentiel.
        route_id = source.get('route_map',{}).get(v.trip.route_id, source.get('route_prefix','')+v.trip.route_id)
        route = route_index.get(route_id)
        if route and route['agency'] != source['network_id']:
            route = None
        stop_status={0:'IN_TRANSIT_TO',1:'STOPPED_AT',2:'INCOMING_AT'}.get(int(v.current_status)) if v.HasField('current_status') else None
        raw_label=v.vehicle.label if v.vehicle.HasField('label') else None
        vehicles.append({'id':source['id']+':'+(v.vehicle.id or e.id),'vehicle_label':None if source.get('vehicle_label_is_destination') else raw_label,'destination':raw_label if source.get('vehicle_label_is_destination') else None,'registration':v.vehicle.license_plate if v.vehicle.HasField('license_plate') else None,'trip_id':v.trip.trip_id if v.trip.HasField('trip_id') else None,'stop_id':v.stop_id if v.HasField('stop_id') else None,'stop_sequence':v.current_stop_sequence if v.HasField('current_stop_sequence') else None,'stop_status':stop_status,'network':source['network_id'],'route':route_id if route else None,'line':route['name'] if route else '?','color':route['color'] if route else '64748B','mode':route['mode'] if route else None,'lat':lat,'lon':lon,'timestamp':stamp,'bearing':v.position.bearing if v.position.HasField('bearing') else None,'speed':v.position.speed if v.position.HasField('speed') else None})
    old_feed = not feed_stamp or now-feed_stamp>120 or feed_stamp-now>60
    return {'status':'stale' if old_feed or (outdated and not vehicles) else 'ok','timestamp':feed_stamp,'vehicles':vehicles,'outdated':outdated,'unmapped':sum(v['route'] is None for v in vehicles)}


class Realtime:
    def __init__(self, path,transport=None):
        self.sources = json.loads(Path(path).read_text(encoding='utf-8'))
        ids = [s['id'] for s in self.sources]
        if len(set(ids)) != len(ids):
            raise ValueError('Identifiants de connecteurs dupliqués')
        self.cache = {}
        self.locks = {s['id']:Lock() for s in self.sources}
        self.alert_locks = {s['id']:Lock() for s in self.sources}
        self.transport=transport

    def one(self, source, routes):
        sid = source['id']
        with self.locks[sid]:
            cached = self.cache.get(sid)
            if cached and time.monotonic()-cached[0]<20:
                return cached[1]
            base = {k:source[k] for k in ('id','name','network_id','source_page') if k in source}
            try:
                if self.transport:
                    data=self.transport.get(source['vehicles_url'],ttl=20)
                else:
                    request = urllib.request.Request(source['vehicles_url'],headers={'User-Agent':'Traverse/0.2 (public transport explorer)'})
                    with urllib.request.urlopen(request,timeout=6) as r:
                        data = r.read(8*1024*1024+1)
                if len(data)>8*1024*1024:
                    raise ValueError('Flux trop volumineux')
                result = dict(base,**decode_vehicles(data,source,routes))
            except ImportError:
                result = dict(base,status='dependency_missing',vehicles=[],message='Module GTFS-RT non installé.')
            except Exception as error:
                # Aucun détail technique ni URL avec identifiant dans les réponses.
                LOG.warning('Connecteur %s : %s',sid,type(error).__name__)
                result = dict(base,status='error',vehicles=[],message='Flux temporairement indisponible ; positions non affichées.')
            self.cache[sid]=(time.monotonic(),result)
            return result

    def get(self, routes, network=''):
        sources = [s for s in self.sources if s.get('vehicles_url') and (not network or s['network_id']==network)]
        if not sources:
            return {'status':'not_configured','sources':[],'vehicles':[],'message':'Aucun flux de positions connecté pour ce réseau.'}
        with ThreadPoolExecutor(max_workers=min(6,len(sources))) as pool:
            results = list(pool.map(lambda s:self.one(s,routes),sources))
        now = time.time()
        # Contrôle de fraîcheur aussi lors des lectures du cache.
        vehicles = [v for r in results for v in r['vehicles'] if -60<=now-v['timestamp']<=120]
        statuses = []
        for r in results:
            summary = {k:v for k,v in r.items() if k != 'vehicles'}
            if summary.get('status')=='ok' and summary.get('timestamp') and now-summary['timestamp']>120:
                summary['status']='stale'
            statuses.append(summary)
        return {'status':'ok' if all(r['status']=='ok' for r in statuses) else 'degraded','sources':statuses,'vehicles':vehicles}

    def alerts(self, routes, network=''):
        sources = [s for s in self.sources if s.get('alerts_url') and (not network or s['network_id']==network)]
        if not sources:
            return {'status':'not_configured','items':[],'message':'Aucun flux de perturbations connecté pour ce réseau.'}
        def one(source):
            key=source['id']+':alerts'
            with self.alert_locks[source['id']]:
                cached=self.cache.get(key)
                if cached and time.monotonic()-cached[0]<30:
                    return cached[1]
                try:
                    if self.transport:
                        data=self.transport.get(source['alerts_url'],ttl=30)
                    else:
                        req=urllib.request.Request(source['alerts_url'],headers={'User-Agent':'Traverse/0.2'})
                        with urllib.request.urlopen(req,timeout=6) as r:
                            data=r.read(8*1024*1024+1)
                    if len(data)>8*1024*1024:
                        raise ValueError('Flux trop volumineux')
                    result=decode_alerts(data,source,routes)
                except Exception as error:
                    LOG.warning('Alertes %s : %s',source['id'],type(error).__name__)
                    result={'status':'error','items':[]}
                if result['status']!='ok' and source.get('sx_url') and self.transport:
                    from .sncf import situations
                    try:
                        result=situations(self.transport.get(source['sx_url'],ttl=60),time.time())
                    except Exception as error:
                        LOG.warning('Situations SNCF : %s',type(error).__name__)
                self.cache[key]=(time.monotonic(),result)
                return result
        with ThreadPoolExecutor(max_workers=min(6,len(sources))) as pool:
            results=list(pool.map(one,sources))
        return {'status':'ok' if all(r['status']=='ok' for r in results) else 'degraded','items':[a for r in results for a in r['items']], 'message':'Alertes des flux connectés uniquement. Couverture régionale partielle.'}
