"""GBFS 2/3 : valeurs absentes distinctes de zéro, stations périmées signalées."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
import logging
from pathlib import Path
from threading import Lock
import time
import urllib.request

LOG=logging.getLogger(__name__)


def timestamp(value):
    if isinstance(value,(int,float)):
        return float(value)
    if isinstance(value,str):
        return datetime.fromisoformat(value.replace('Z','+00:00')).timestamp()
    return None


def discovery_feeds(data):
    data=data['data']
    if 'feeds' not in data:
        data=data.get('fr') or data.get('en') or next(iter(data.values()))
    return {f['name']:f['url'] for f in data['feeds']}


def normalize_stations(information,status,source,now=None):
    now=now or time.time()
    stamp=timestamp(status.get('last_updated'))
    states={str(s['station_id']):s for s in status['data']['stations']}
    stations=[]
    for i in information['data']['stations']:
        s=states.get(str(i['station_id']))
        reported=timestamp(s.get('last_reported')) if s else None
        reported=reported or stamp
        fresh=bool(s and stamp and -60<=now-stamp<=300 and reported and -60<=now-reported<=300)
        renting=bool(s and s.get('is_installed') and s.get('is_renting'))
        returning=bool(s and s.get('is_installed') and s.get('is_returning'))
        name=i.get('name','Station')
        if isinstance(name,list):
            name=next((x['text'] for x in name if x.get('language','').startswith('fr')),name[0]['text'] if name else 'Station')
        stations.append({'id':source['id']+':'+str(i['station_id']),'system':source['name'],'name':name,'lat':float(i['lat']),'lon':float(i['lon']),'timestamp':reported,'available':fresh and renting,'bikes':s.get('num_vehicles_available',s.get('num_bikes_available')) if fresh and renting else None,'docks':s.get('num_docks_available') if fresh and returning else None})
    return {'stations':stations,'status':'ok' if stamp and -60<=now-stamp<=300 else 'stale'}


class Bikes:
    def __init__(self,path):
        self.sources=json.loads(Path(path).read_text(encoding='utf-8'))
        self.cache={}
        self.locks={s['id']:Lock() for s in self.sources}
        self.urls={}

    def fetch(self,url):
        req=urllib.request.Request(url,headers={'User-Agent':'Traverse/0.1 (GBFS)'})
        with urllib.request.urlopen(req,timeout=5) as r:
            data=r.read(8*1024*1024+1)
        if len(data)>8*1024*1024:
            raise ValueError('Flux trop volumineux')
        return json.loads(data)

    def one(self,source):
        sid=source['id']
        with self.locks[sid]:
            cached=self.cache.get(sid)
            if cached and time.monotonic()-cached[0]<30:
                return cached[1]
            try:
                if sid not in self.urls:
                    if source.get('discovery_url'):
                        feeds=discovery_feeds(self.fetch(source['discovery_url']))
                        self.urls[sid]=(feeds['station_information'],feeds['station_status'])
                    else:
                        self.urls[sid]=(source['information_url'],source['status_url'])
                info_url,status_url=self.urls[sid]
                with ThreadPoolExecutor(max_workers=2) as pool:
                    info_future=pool.submit(self.fetch,info_url)
                    status_future=pool.submit(self.fetch,status_url)
                    result=normalize_stations(info_future.result(),status_future.result(),source)
            except Exception as error:
                LOG.warning('Vélos %s : %s',sid,type(error).__name__)
                result={'status':'error','stations':[]}
                self.urls.pop(sid,None)
            result.update({'id':sid,'name':source['name']})
            self.cache[sid]=(time.monotonic(),result)
            return result

    def get(self,network=''):
        sources=[s for s in self.sources if not network or s.get('network_id')==network]
        if not sources:
            return {'status':'not_configured','stations':[],'sources':[],'message':'Aucun service vélo connecté pour ce réseau.'}
        with ThreadPoolExecutor(max_workers=min(10,len(sources))) as pool:
            results=list(pool.map(self.one,sources))
        # Le cache n'autorise jamais à afficher un ancien nombre comme actuel.
        stations=[]
        for r in results:
            for station in r['stations']:
                station=dict(station)
                if station['timestamp'] is None or not -60<=time.time()-station['timestamp']<=300:
                    station.update(bikes=None,docks=None,available=False)
                stations.append(station)
        return {'status':'ok' if all(r['status']=='ok' for r in results) else 'degraded','stations':stations,'sources':[{k:v for k,v in r.items() if k!='stations'} for r in results],'message':'Certains services vélo sont indisponibles ou leurs données sont anciennes.'}
