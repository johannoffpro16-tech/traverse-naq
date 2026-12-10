"""Prévisions GTFS-RT : rapprochement vérifié, suppressions et repli explicite."""
from datetime import datetime,timezone
import hashlib
import json
from pathlib import Path
from threading import Lock
import time
from zoneinfo import ZoneInfo
from . import store
from .transport import FetchError


def iso(stamp):
    return datetime.fromtimestamp(stamp,timezone.utc).isoformat()


def service_day(update,row):
    if update.trip.start_date:
        return update.trip.start_date==row['service_date']
    # Sans date, ne pas reporter une observation d'aujourd'hui sur la même course demain.
    return row['service_date']==datetime.fromtimestamp(update.timestamp or time.time(),ZoneInfo('Europe/Paris')).strftime('%Y%m%d') and abs(row['timestamp']-(update.timestamp or time.time()))<6*3600


def forecast(update,row,aliases,now):
    """Retourne None si aucune prévision sûre, sans convertir NO_DATA en retard nul."""
    relationship=update.trip.schedule_relationship
    if relationship in (3,7):
        return dict(row,kind='cancelled',expected_at=None,delay_seconds=None)
    if relationship not in (0,):
        return None
    propagated=update.delay if update.HasField('delay') else None
    ordered=sorted(update.stop_time_update,key=lambda u:u.stop_sequence if u.HasField('stop_sequence') else 10**9)
    for stop in ordered:
        mapped=aliases['stops'].get(stop.stop_id) if stop.stop_id else None
        exact=(stop.HasField('stop_sequence') and stop.stop_sequence==row['sequence'])
        if not stop.HasField('stop_sequence') and mapped==row.get('stop_id'):
            # Un stop_id sans ordre peut désigner plusieurs visites dans une boucle.
            exact=row.get('unique_stop_in_trip',False)
        if not stop.HasField('stop_sequence') and not exact:
            continue
        if stop.HasField('stop_sequence') and stop.stop_sequence>row['sequence']:
            break
        if exact and stop.stop_id and mapped!=row.get('stop_id'):
            return None
        if stop.schedule_relationship==2:  # NO_DATA coupe la propagation.
            propagated=None
            if exact:return None
            continue
        if exact and stop.schedule_relationship==1:
            return dict(row,kind='skipped',expected_at=None,delay_seconds=None)
        dep=stop.departure if stop.HasField('departure') else None
        arr=stop.arrival if stop.HasField('arrival') else None
        event=dep or arr
        if exact and event is not None:
            if event.HasField('time') and event.time>0:
                stamp=event.time
            elif event.HasField('delay'):
                stamp=row['timestamp']+event.delay
            else:
                stamp=None
            if stamp is not None:
                return dict(row,kind='realtime',timestamp=stamp,expected_at=iso(stamp),delay_seconds=(stamp-row['timestamp']) if dep is not None or event.HasField('delay') else None,time_kind='departure' if dep is not None else 'arrival',uncertainty=event.uncertainty if event.HasField('uncertainty') else None)
        if event is not None:
            propagated=event.delay if event.HasField('delay') else None
    if propagated is not None:
        stamp=row['timestamp']+propagated
        return dict(row,kind='realtime',timestamp=stamp,expected_at=iso(stamp),delay_seconds=propagated,time_kind='departure',propagated=True)
    return None


class Predictions:
    def __init__(self,sources,aliases_path,transport,siri=None):
        self.sources=sources
        self.aliases_path=Path(aliases_path)
        self.transport=transport
        self.siri=siri
        self.decoded={}
        self.mapping={}
        self.mapping_mtime=None
        self.lock=Lock()

    def aliases(self,fingerprint):
        try:
            mtime=self.aliases_path.stat().st_mtime_ns
        except FileNotFoundError:
            return {}
        with self.lock:
            if mtime!=self.mapping_mtime:
                self.mapping=json.loads(self.aliases_path.read_text(encoding='utf-8'))
                self.mapping_mtime=mtime
            if self.mapping.get('database_sha256')!=fingerprint:
                return {}
            return self.mapping.get('sources',{})

    def load(self,source,now):
        from google.transit import gtfs_realtime_pb2 as pb
        raw=self.transport.get(source['trip_updates_url'],ttl=20)
        digest=hashlib.sha256(raw).digest()
        cached=self.decoded.get(source['id'])
        if cached and cached[0]==digest:
            feed=cached[1]
        else:
            feed=pb.FeedMessage();feed.ParseFromString(raw)
            self.decoded[source['id']]=(digest,feed)
        if feed.header.incrementality==1:
            raise FetchError('unsupported','Flux différentiel non pris en charge.')
        stamp=feed.header.timestamp if feed.header.HasField('timestamp') else None
        if not stamp or not -60<=now-stamp<=180:
            raise FetchError('stale','Le flux de prévisions est ancien.')
        return feed,stamp

    def apply(self,db,stop,network='',now=None):
        moment=now or datetime.now(timezone.utc)
        epoch=moment.timestamp()
        base=store.departures(db,stop,moment,network,past=3*3600,limit=None)
        meta=store.metadata(db)
        aliases=self.aliases(meta['source_sha256'])
        agency_ids={r[0] for r in db.execute('SELECT DISTINCT r.agency FROM routes r JOIN stop_routes sr ON sr.route=r.id WHERE sr.stop=?',(stop,))}
        if network:agency_ids &= {network}
        routes={r['id']:r for r in store.routes(db)}
        items=[dict(r,stop_id=stop) for r in base['items']]
        reports=[]
        by_trip={}
        for i,row in enumerate(items):by_trip.setdefault(row['trip'],[]).append(i)
        # Pour les rares messages sans stop_sequence, ne jamais choisir entre deux visites.
        for row in items:row['unique_stop_in_trip']=False
        for source in self.sources:
            if not source.get('trip_updates_url') or not (agency_ids & set(source.get('network_ids',[source['network_id']]))):
                continue
            sid=source['id'];mapping=aliases.get(sid)
            if sid=='sncf':
                mapping={'stops':{stop:stop},'trips':{r['trip']:[r['trip']] for r in items if r['agency']=='SNCF:Rail'},'routes':{r['route']:r['route'] for r in items if r['agency']=='SNCF:Rail'}}
            report={'id':sid,'name':source['name'],'source_page':source['source_page'],'matched':0,'unmapped':0}
            reports.append(report)
            if not mapping or not mapping.get('stops'):
                report.update(status='mapping_missing',message='Correspondances GTFS à actualiser.');continue
            try:
                feed,stamp=self.load(source,epoch)
                report.update(status='ok',timestamp=stamp)
            except ImportError:
                report.update(status='dependency_missing',message='Module GTFS-RT non installé.');continue
            except FetchError as error:
                report.update(status=error.status,message=error.message,retry_after=error.retry_after);continue
            except Exception:
                report.update(status='invalid_response',message='Réponse du fournisseur inexploitable.');continue
            seen=set()
            for entity in feed.entity:
                if not entity.HasField('trip_update'):continue
                update=entity.trip_update
                observed=update.timestamp if update.HasField('timestamp') else stamp
                if update.trip.schedule_relationship not in (3,7) and not -60<=epoch-observed<=180:
                    continue
                raw_trip=update.trip.trip_id
                local_trips=mapping['trips'].get(raw_trip,[])
                raw_route=update.trip.route_id
                journey=mapping.get('journeys',{}).get(raw_trip,{})
                route_id=mapping['routes'].get(raw_route) or journey.get('route')
                candidate_indexes=[i for t in local_trips for i in by_trip.get(t,[]) if service_day(update,items[i])]
                for i in candidate_indexes:
                    row=items[i]
                    if route_id and row['route']!=route_id:continue
                    predicted=forecast(update,row,mapping,epoch)
                    if predicted:
                        predicted.update(source_id=sid,observed_at=observed)
                        items[i]=predicted
                        seen.add((raw_trip,row['service_date'],row['sequence']))
                        report['matched']+=1
                # Une course récente peut manquer dans l'ancien GTFS régional.
                # Ses passages explicitement horodatés restent exploitables si le
                # quai et la ligne sont vérifiés dans les GTFS des deux producteurs.
                if update.trip.schedule_relationship!=0 or route_id not in routes:
                    continue
                route=routes[route_id]
                if route['agency'] not in agency_ids:continue
                for call in update.stop_time_update:
                    if mapping['stops'].get(call.stop_id)!=stop:continue
                    day=update.trip.start_date
                    seq=call.stop_sequence if call.HasField('stop_sequence') else None
                    if (raw_trip,day,seq) in seen:continue
                    if call.schedule_relationship in (1,2):continue
                    event=call.departure if call.HasField('departure') else call.arrival if call.HasField('arrival') else None
                    if event is None or not event.HasField('time') or event.time<=0:continue
                    when=event.time
                    if not epoch<=when<=epoch+86400:continue
                    aimed=when-event.delay if event.HasField('delay') else None
                    matches=[i for i,r in enumerate(items) if r['route']==route_id and r['kind']=='scheduled' and aimed is not None and abs(r['timestamp']-aimed)<1]
                    extra={'trip':source['trip_prefix']+raw_trip,'service_date':day,'sequence':seq,'stop_id':stop,'agency':route['agency'],'route':route_id,'line':route['name'],'color':route['color'],'destination':journey.get('destination') or route['description'] or 'Destination non renseignée','scheduled_at':iso(aimed) if aimed is not None else None,'timestamp':when,'kind':'realtime','expected_at':iso(when),'delay_seconds':event.delay if event.HasField('delay') else None,'reservation_required':False,'source_id':sid,'observed_at':observed,'time_kind':'departure' if call.HasField('departure') else 'arrival','uncertainty':event.uncertainty if event.HasField('uncertainty') else None,'additional':len(matches)!=1}
                    if len(matches)==1:
                        items[matches[0]]=dict(items[matches[0]],**{k:v for k,v in extra.items() if k not in ('trip','service_date','sequence','scheduled_at')})
                    else:
                        items.append(extra)
                    report['matched']+=1
                    seen.add((raw_trip,day,seq))
                if raw_trip not in mapping['trips']:
                    report['unmapped']+=1
        rail = next((s for s in self.sources if s.get('et_url') and s['network_id'] in agency_ids),None)
        if rail and any(r['kind']=='scheduled' and r['agency']=='SNCF:Rail' and epoch<=r['timestamp']<=epoch+3600 for r in items):
            from .sncf import apply_estimates
            try:
                matched=apply_estimates(self.transport.get(rail['et_url'],ttl=60),items,stop,epoch)
                reports.append(dict(id='sncf-siri',status='ok',matched=matched))
            except FetchError as error:
                reports.append(dict(id='sncf-siri',status=error.status))
        if self.siri:
            siri_items,siri_reports=self.siri.departures(items,stop,agency_ids,routes,epoch)
            items=siri_items;reports.extend(siri_reports)
        items=[r for r in items if epoch<=r['timestamp']<=epoch+86400]
        items.sort(key=lambda r:r['timestamp'])
        result=dict(base,items=items[:30],prediction_sources=reports,realtime_count=sum(r['kind']=='realtime' for r in items[:30]))
        result['message']='Prévisions du réseau et horaires théoriques distingués pour chaque passage.'
        result['status']='ok' if result['items'] else base['status']
        return result
