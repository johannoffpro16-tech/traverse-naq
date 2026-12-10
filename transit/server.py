"""Application WSGI : API et interface locale, sans dépendance pour la carte."""
import argparse
from datetime import datetime
import json
import logging
import math
import mimetypes
import os
from pathlib import Path
from socketserver import ThreadingMixIn
from urllib.parse import parse_qs, unquote
from wsgiref.simple_server import WSGIServer, make_server
from . import store, otp, transitous
from .community import Community
from .gtfs import ROOT
from .realtime import Realtime
from .bikes import Bikes
from .transport import Transport
from .siri import Siri
from .predictions import Predictions
from .tc_infos import TCInfos

LOG = logging.getLogger(__name__)


class Application:
    def __init__(self, database=None, config=None):
        self.community = Community()
        self.database = Path(database or os.environ.get('TRAVERSE_DB',ROOT/'data'/'region.sqlite'))
        self.transport=Transport(self.database.parent/'runtime.sqlite')
        self.siri=Siri(ROOT/'config'/'siri.json',self.transport)
        self.realtime = Realtime(config or ROOT/'config'/'realtime.json',self.transport)
        self.tc_infos = TCInfos(ROOT/'config'/'tc-infos.json',self.transport)
        aliases_path = Path(os.environ.get('TRAVERSE_ALIASES', self.database.parent/'aliases.json'))
        self.predictions=Predictions(self.realtime.sources,aliases_path,self.transport,self.siri)
        self.bikes = Bikes(ROOT/'config'/'bikes.json')
        self.allowed_origins = {origin.strip().rstrip('/') for origin in os.environ.get('TRAVERSE_ORIGIN','').split(',') if origin.strip()}

    def api(self, path, q):
        if not self.database.exists():
            return 503, {'error':'database_missing','message':'Importer les données GTFS avant de démarrer.'}
        with store.connection(self.database) as db:
            if path == '/api/community':
                return 200,{'items':self.community.read(q.get('network',''))}
            if path == '/api/bike-plan':
                return otp.plan(db,q)
            if path == '/api/transitous-plan':
                return 200, transitous.plan(db,q,self.transport,self.predictions,self.realtime,self.realtime.sources)
            if path == '/api/nearby':
                lat,lon=float(q['lat']),float(q['lon'])
                if not (-90<=lat<=90 and -180<=lon<=180): raise ValueError('Coordonnées invalides.')
                rows=db.execute('SELECT id,name,lat,lon FROM stops WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?',(lat-.015,lat+.015,lon-.024,lon+.024))
                stops=[dict(r,metres=round(111200*math.hypot(r['lat']-lat,(r['lon']-lon)*math.cos(math.radians(lat))))) for r in rows]
                return 200,{'items':sorted((r for r in stops if r['metres']<=1500),key=lambda r:r['metres'])[:5]}
            if path == '/api/health':
                return 200, {'status':'ok','data':store.metadata(db)}
            if path == '/api/networks':
                data = store.networks(db)
                live_ids = {s['network_id'] for s in self.realtime.sources if s.get('vehicles_url')}
                alert_ids = {s['network_id'] for s in self.realtime.sources if s.get('alerts_url')}
                prediction_ids = {n for s in self.realtime.sources if s.get('trip_updates_url') for n in s.get('network_ids',[s['network_id']])}
                bike_ids = {s['network_id'] for s in self.bikes.sources}
                for n in data:
                    n['positions_configured'] = n['id'] in live_ids
                    n['positions_siri']=n['id'] in self.siri.networks
                    n['predictions_configured']=n['id'] in prediction_ids or n['id'] in self.siri.networks
                    n['alerts_configured'] = n['id'] in alert_ids or n['id'] in self.siri.networks
                    n['bikes_configured'] = n['id'] in bike_ids
                    n['modes'] = [int(x) for x in (n['modes'] or '').split(',') if x]
                return 200, {'items':data,'data':store.metadata(db)}
            if path == '/api/routes':
                return 200, {'items':store.routes(db,q.get('network',''),q.get('q',''))}
            if path == '/api/route':
                return 200, store.route_detail(db,q.get('id',''))
            if path == '/api/stops':
                bbox = None
                if q.get('bbox'):
                    bbox = tuple(map(float,q['bbox'].split(',')))
                    if len(bbox)!=4 or not all(math.isfinite(x) for x in bbox):
                        raise ValueError('Zone géographique incorrecte')
                    w,s,e,n = bbox
                    if not -180<=w<=e<=180 or not -90<=s<=n<=90:
                        raise ValueError('Zone géographique incorrecte')
                limit = int(q.get('limit',500))
                if not 1<=limit<=1500:
                    raise ValueError('Limite attendue : 1 à 1500')
                return 200, store.stops(db,q.get('network',''),q.get('q',''),bbox,limit,q.get('route',''))
            if path == '/api/stop':
                found = db.execute('SELECT * FROM stops WHERE id=?',(q.get('id',''),)).fetchone()
                if not found:
                    raise LookupError('Arrêt inconnu')
                routes = [dict(r) for r in db.execute('SELECT r.*,a.name AS network_name FROM routes r JOIN agencies a ON a.id=r.agency JOIN stop_routes sr ON sr.route=r.id WHERE sr.stop=? ORDER BY r.name',(found['id'],))]
                return 200, {'stop':dict(found),'routes':routes}
            if path == '/api/vehicle-info':
                network=q.get('network','')[:160]
                if network not in self.tc_infos.networks:
                    return 200,{'status':'unsupported','item':None}
                try:
                    raw_mode=q.get('mode','')[:2]
                    mode=int(raw_mode) if raw_mode.isdigit() else None
                    item=self.tc_infos.lookup(network,q.get('label','')[:120],q.get('vehicle','')[:160],q.get('registration','')[:32],mode)
                except Exception as error:
                    LOG.warning('TC Infos réseau %s : %s',network,type(error).__name__)
                    return 200,{'status':'unavailable','item':None,'message':'Traverse ne parvient pas à joindre TC-Infos. Vérifie l’accès Internet du serveur puis réessaie.'}
                return 200,{'status':'ok' if item else 'not_found','item':item}
            if path == '/api/address-journeys':
                origin=(float(q['fromLat']),float(q['fromLon']))
                destination=(float(q['toLat']),float(q['toLon']))
                if not all(math.isfinite(x) for x in origin+destination):raise ValueError('Coordonnées invalides.')
                if not (42<=origin[0]<=48 and -3<=origin[1]<=4 and 42<=destination[0]<=48 and -3<=destination[1]<=4):
                    raise ValueError('Les deux adresses doivent se trouver en Nouvelle-Aquitaine.')
                return 200,store.address_journeys(db,origin,destination,datetime.fromisoformat(q['at'].replace('Z','+00:00')) if q.get('at') else None)
            if path == '/api/journeys':
                now = datetime.fromisoformat(q['at'].replace('Z','+00:00')) if q.get('at') else None
                return 200, store.journeys(db, q.get('from',''), q.get('to',''), now)
            if path == '/api/departures':
                now = datetime.fromisoformat(q['at'].replace('Z','+00:00')) if q.get('at') else None
                if now is not None:
                    return 200, store.departures(db,q.get('id',''),now,q.get('network',''))
                return 200, self.predictions.apply(db,q.get('id',''),q.get('network',''))
            if path == '/api/live':
                routes = {r['id']:r for r in store.routes(db)}
                base=self.realtime.get(routes,q.get('network',''))
                siri=self.siri.vehicles(routes,q.get('network',''),q.get('route',''))
                vehicles=base['vehicles']+siri['vehicles']
                # Complète les véhicules uniquement avec le GTFS déjà importé et
                # uniquement quand l'identifiant de course/quai correspond exactement.
                for field,sql,select in (
                    ('trip_id','SELECT t.id,t.headsign,s.name AS terminus FROM trips t LEFT JOIN stops s ON s.id=t.last_stop WHERE t.id IN ({})','trip'),
                    ('stop_id','SELECT id,name FROM stops WHERE id IN ({})','stop'),
                ):
                    values=list(dict.fromkeys(v.get(field) for v in vehicles if isinstance(v.get(field),str) and v.get(field)))
                    matches={}
                    for start in range(0,len(values),800):
                        batch=values[start:start+800]
                        rows=db.execute(sql.format(','.join('?' for _ in batch)),batch)
                        matches.update({row['id']:dict(row) for row in rows})
                    for vehicle in vehicles:
                        match=matches.get(vehicle.get(field))
                        if not match:continue
                        if select=='trip':
                            vehicle['destination']=vehicle.get('destination') or match.get('headsign') or match.get('terminus')
                        else:
                            vehicle['stop_name']=match.get('name')
                return 200, {'status':base['status'] if base['sources'] else siri['status'],'sources':base['sources']+siri['sources'],'vehicles':vehicles}
            if path == '/api/alerts':
                network = q.get('network','')
                routes = {r['id']:r for r in store.routes(db)}
                base=self.realtime.alerts(routes,q.get('network',''))
                if network and base['status']=='ok' and (base['items'] or network not in self.siri.networks):return 200,base
                siri=self.siri.alerts(routes,q.get('network',''))
                status='ok' if siri['status']=='ok' else 'partial' if base['status']=='ok' else siri['status']
                return 200,{'status':status,'items':base['items']+siri['items'],'sources':siri.get('sources',[]),'message':siri.get('sources',[{}])[0].get('message','Alertes des sources connectées uniquement.') if siri.get('sources') else 'Aucun flux de perturbations connecté.'}
            if path == '/api/realtime-status':
                return 200,{'siri':self.siri.reports,'sources':[{'id':s['id'],'name':s['name'],'network_ids':s.get('network_ids',[s['network_id']]),'departures':bool(s.get('trip_updates_url')),'vehicles':bool(s.get('vehicles_url')),'alerts':bool(s.get('alerts_url')),'source_page':s['source_page']} for s in self.realtime.sources]}
            if path == '/api/bikes':
                return 200,self.bikes.get(q.get('network',''))
        return 404, {'error':'not_found','message':'Ressource inconnue.'}

    def __call__(self, environ, start_response):
        path = unquote(environ.get('PATH_INFO','/'))
        method = environ.get('REQUEST_METHOD','GET')
        headers = [('X-Content-Type-Options','nosniff'),('Referrer-Policy','strict-origin-when-cross-origin')]
        request_origin = environ.get('HTTP_ORIGIN','').rstrip('/')
        if request_origin and request_origin in self.allowed_origins:
            headers.extend([('Access-Control-Allow-Origin',request_origin),('Vary','Origin')])
        try:
            if method == 'OPTIONS':
                if request_origin and request_origin not in self.allowed_origins:
                    status,body,mime = 403,b'Origin not allowed','text/plain'
                else:
                    status,body,mime = 204,b'','text/plain'
                    headers.extend([('Access-Control-Allow-Methods','GET, HEAD, POST, OPTIONS'),('Access-Control-Allow-Headers','Content-Type'),('Access-Control-Max-Age','600')])
            elif path=='/api/community' and method=='POST':
                from urllib.parse import urlsplit
                origin=urlsplit(request_origin)
                same_origin=bool(origin.netloc and origin.netloc==environ.get('HTTP_HOST'))
                allowed_cross_origin=request_origin in self.allowed_origins
                if not (same_origin or allowed_cross_origin) or environ.get('CONTENT_TYPE','').split(';',1)[0].strip().lower()!='application/json':
                    raise ValueError('Origine refusée.')
                size=int(environ.get('CONTENT_LENGTH') or 0)
                if not 1<=size<=2048: raise ValueError('Observation invalide.')
                record=json.loads(environ['wsgi.input'].read(size))
                if not isinstance(record,dict): raise ValueError('Observation invalide.')
                with store.connection(self.database) as db: self.community.update(db,record)
                status,body,mime=200,b'{}','application/json'
            elif method not in ('GET','HEAD'):
                status,body,mime = 405,b'Method not allowed','text/plain'
                headers.append(('Allow','GET, HEAD, POST, OPTIONS'))
            elif path.startswith('/api/'):
                q = {k:v[0] for k,v in parse_qs(environ.get('QUERY_STRING','')).items()}
                status,obj = self.api(path,q)
                body,mime = json.dumps(obj,ensure_ascii=False,allow_nan=False,separators=(',',':')).encode(),'application/json; charset=utf-8'
                headers.append(('Cache-Control','no-store' if path in ('/api/live','/api/departures','/api/community','/api/nearby') else 'public, max-age=30'))
            else:
                web = (ROOT/'web').resolve()
                target = (web/(path.lstrip('/') or 'index.html')).resolve()
                if web not in target.parents or not target.is_file():
                    status,body,mime = 404,b'Not found','text/plain'
                else:
                    status,body,mime = 200,target.read_bytes(),mimetypes.guess_type(str(target))[0] or 'application/octet-stream'
        except (ValueError,LookupError) as error:
            status,body,mime = (404 if isinstance(error,LookupError) else 400),json.dumps({'message':str(error)},ensure_ascii=False).encode(),'application/json; charset=utf-8'
        except Exception:
            LOG.exception('Erreur de traitement %s',path)
            status,body,mime = 500,b'{"message":"Erreur du service. Consulter les journaux du serveur."}','application/json'
        phrases = {200:'OK',204:'No Content',400:'Bad Request',404:'Not Found',405:'Method Not Allowed',500:'Internal Server Error',503:'Service Unavailable'}
        headers.extend([('Content-Type',mime),('Content-Length',str(len(body)))])
        start_response(str(status)+' '+phrases.get(status,'Error'),headers)
        return [b'' if method=='HEAD' else body]


class ThreadedServer(ThreadingMixIn,WSGIServer):
    daemon_threads = True


application = Application()


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--host',default='127.0.0.1')
    p.add_argument('--port',type=int,default=8000)
    p.add_argument('--database',type=Path)
    args = p.parse_args()
    logging.basicConfig(level=logging.INFO,format='%(levelname)s %(message)s')
    app = Application(args.database)
    with make_server(args.host,args.port,app,server_class=ThreadedServer) as server:
        print('Traverse prêt : http://'+args.host+':'+str(args.port),flush=True)
        server.serve_forever()


if __name__ == '__main__':
    main()
