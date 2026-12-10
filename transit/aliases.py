"""Correspondances validées entre GTFS producteurs et agrégat régional.

Une référence de course n'est retenue qu'avec sa ligne ; les quais sont ensuite
contrôlés par séquence, horaire et coordonnées. Les correspondances ambiguës
sont exclues, plutôt que choisies par proximité.
"""
import argparse
import csv
from datetime import datetime,timezone
import hashlib
import io
import json
from pathlib import Path
import re
import sqlite3
import tempfile
import urllib.request
import zipfile
from .gtfs import ROOT,rows,seconds,normalize
from .store import connection,metadata


def build(database,sources,archives,target):
    with connection(database) as db:
        routes={r['id']:dict(r) for r in db.execute('SELECT * FROM routes')}
        trips={r['id']:dict(r) for r in db.execute('SELECT id,route FROM trips')}
        stops={r['id']:dict(r) for r in db.execute('SELECT id,name,lat,lon FROM stops')}
        fingerprint=metadata(db)['source_sha256']
    result={'database_sha256':fingerprint,'built_at':datetime.now(timezone.utc).isoformat(),'sources':{}}
    prepared={}
    for source in sources:
        sid=source['id']
        if sid not in archives:
            continue
        with zipfile.ZipFile(archives[sid]) as z:
            native_routes={r['route_id']:r for r in rows(z,'routes.txt')}
            native_stops={r['stop_id']:r for r in rows(z,'stops.txt')}
            native_trips={r['trip_id']:r for r in rows(z,'trips.txt')}
            native_calls={}
            for r in rows(z,'stop_times.txt'):
                native_calls.setdefault(r['trip_id'],{})[int(r['stop_sequence'])]=(r['stop_id'],seconds(r.get('departure_time') or r.get('arrival_time')))
        route_aliases={}
        for rid,r in native_routes.items():
            local=source.get('route_prefix','')+rid
            if local in routes and routes[local]['agency'] in source.get('network_ids',[source['network_id']]) and routes[local]['name']==r.get('route_short_name') and routes[local]['mode']==int(r['route_type']):
                route_aliases[rid]=local
        if source.get('stable_trip_key')=='tbm_course':
            for rid,r in native_routes.items():
                if rid in route_aliases and r.get('ineo_id'):
                    route_aliases[r['ineo_id']]=route_aliases[rid]
        exact,pending={},{}
        # Variantes TBM : le champ officiel ineo_id_course identifie la course.
        # La variante candidate doit ensuite présenter le même horaire à chaque
        # séquence ; une suppression de suffixe seule ne constitue pas un lien.
        stable={}
        if source.get('stable_trip_key')=='tbm_course':
            for tid,t in trips.items():
                if t['route'] in route_aliases.values():
                    m=re.fullmatch(re.escape(source['trip_prefix'])+r'([bt])_(\d+)_\d+',tid)
                    if m:stable.setdefault((m[1],m[2],t['route']),[]).append(tid)
        for raw,t in native_trips.items():
            if t['route_id'] not in route_aliases:
                continue
            local=source['trip_prefix']+raw
            candidates=[]
            if local in trips and trips[local]['route']==route_aliases[t['route_id']]:
                candidates=[local]
            elif source.get('stable_trip_key')=='tbm_course':
                m=re.fullmatch(r'([bt])_(\d+)_\d+',raw)
                if m:candidates=stable.get((m[1],m[2],route_aliases[t['route_id']]),[])
            for candidate in candidates:
                pending.setdefault(candidate,[]).append((sid,raw))
        journeys={tid:{'route':route_aliases[t['route_id']],'destination':t.get('trip_headsign','')} for tid,t in native_trips.items() if t['route_id'] in route_aliases}
        prepared[sid]={'source':source,'native_stops':native_stops,'calls':native_calls,'pending':pending,'matches':{},'invalid':set(),'seen':{},'routes':route_aliases,'journeys':journeys}
    all_pending={}
    for sid,p in prepared.items():
        for tid,values in p['pending'].items():all_pending.setdefault(tid,[]).extend(values)
    with connection(database) as db:
        for row in db.execute('SELECT trip,stop,sequence,departure FROM times'):
            for sid,raw in all_pending.get(row['trip'],[]):
                p=prepared[sid];key=(raw,row['trip'])
                native=p['calls'].get(raw,{}).get(row['sequence'])
                if native is None or native[1]!=row['departure']:
                    p['invalid'].add(key);continue
                ns=p['native_stops'].get(native[0]);ls=stops.get(row['stop'])
                # La course, la ligne, l'ordre et l'heure doivent déjà correspondre.
                # Les référentiels déplacent parfois les coordonnées d'un même quai.
                same_name=bool(ns and ls and normalize(ns['stop_name'])==normalize(ls['name']))
                same_coords=bool(ns and ls and abs(float(ns['stop_lat'])-ls['lat'])<=0.00002 and abs(float(ns['stop_lon'])-ls['lon'])<=0.00002)
                if not same_name and not same_coords:
                    p['invalid'].add(key);continue
                p['seen'][key]=p['seen'].get(key,0)+1
                p['matches'].setdefault(key,[]).append((native[0],row['stop']))
    for sid,p in prepared.items():
        trip_map,stop_candidates={},{}
        for key,matches in p['matches'].items():
            raw,local=key
            if key in p['invalid'] or p['seen'][key]!=len(p['calls'].get(raw,{})):
                continue
            trip_map.setdefault(raw,[]).append(local)
            for ns,ls in matches:stop_candidates.setdefault(ns,set()).add(ls)
        stop_map={k:next(iter(v)) for k,v in stop_candidates.items() if len(v)==1}
        digest=hashlib.sha256(Path(archives[sid]).read_bytes()).hexdigest()
        result['sources'][sid]={'trips':trip_map,'stops':stop_map,'routes':p['routes'],'journeys':p['journeys'],'native_sha256':digest,'ambiguous_stops':sum(len(v)>1 for v in stop_candidates.values())}
        print(sid,':',len(trip_map),'courses vérifiées,',len(stop_map),'quais vérifiés',flush=True)
    target=Path(target)
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile('w',encoding='utf-8',dir=target.parent,delete=False) as f:
        json.dump(result,f,ensure_ascii=False,separators=(',',':'));temp=Path(f.name)
    temp.replace(target)
    return result


def main():
    p=argparse.ArgumentParser(description='Rapprocher les GTFS producteurs du référentiel régional')
    p.add_argument('--database',type=Path,default=ROOT/'data'/'region.sqlite')
    p.add_argument('--archives',type=Path,help='Dossier avec <id>-static.zip, sinon téléchargement')
    p.add_argument('--output',type=Path,default=ROOT/'data'/'aliases.json')
    a=p.parse_args();sources=json.loads((ROOT/'config'/'realtime.json').read_text())
    if a.archives:
        archives={s['id']:a.archives/(s['id']+'-static.zip') for s in sources if (a.archives/(s['id']+'-static.zip')).exists()}
        build(a.database,sources,archives,a.output)
    else:
        with tempfile.TemporaryDirectory() as temp:
            archives={}
            for s in sources:
                if not s.get('static_url'):continue
                req=urllib.request.Request(s['static_url'],headers={'User-Agent':'Traverse/0.2 (GTFS mapping)'})
                path=Path(temp)/(s['id']+'-static.zip')
                with urllib.request.urlopen(req,timeout=90) as r,path.open('wb') as f:
                    for block in iter(lambda:r.read(1024*1024),b''):f.write(block)
                archives[s['id']]=path
            build(a.database,sources,archives,a.output)


if __name__=='__main__':
    main()
