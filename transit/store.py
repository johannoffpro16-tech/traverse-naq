"""Lectures SQLite indépendantes par requête ; aucun identifiant GTFS raccourci."""
from contextlib import contextmanager
from datetime import datetime, time, timedelta, timezone
import json
from pathlib import Path
import sqlite3
from zoneinfo import ZoneInfo
from .gtfs import normalize


@contextmanager
def connection(path):
    db = sqlite3.connect(Path(path).resolve().as_uri()+'?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    try:
        yield db
    finally:
        db.close()


def metadata(db):
    return {r['key']:json.loads(r['value']) for r in db.execute('SELECT * FROM metadata')}


def networks(db):
    return [dict(r) for r in db.execute('''
    SELECT a.id,a.name,a.timezone,a.url,COUNT(DISTINCT r.id) AS routes,
           GROUP_CONCAT(DISTINCT r.mode) AS modes,
           COUNT(DISTINCT s.id) AS stops,MIN(s.lat) AS south,MAX(s.lat) AS north,
           MIN(s.lon) AS west,MAX(s.lon) AS east
    FROM agencies a LEFT JOIN routes r ON r.agency=a.id
    LEFT JOIN stop_routes sr ON sr.route=r.id LEFT JOIN stops s ON sr.stop=s.id
    GROUP BY a.id ORDER BY a.name COLLATE NOCASE''')]


def routes(db, network='', query=''):
    sql, args = 'SELECT * FROM routes WHERE 1=1', []
    if network:
        sql += ' AND agency=?'
        args.append(network)
    data = [dict(r) for r in db.execute(sql+' ORDER BY name', args)]
    if query:
        q = normalize(query)
        data = [r for r in data if q in normalize(r['name']+' '+r['description'])]
    return data


def stops(db, network='', query='', bbox=None, limit=500, route=''):
    sql, args = 'SELECT s.* FROM stops s WHERE 1=1', []
    if network or route:
        sql += ' AND EXISTS (SELECT 1 FROM stop_routes sr JOIN routes r ON r.id=sr.route WHERE sr.stop=s.id'
        if network:
            sql += ' AND r.agency=?'
            args.append(network)
        if route:
            sql += ' AND sr.route=?'
            args.append(route)
        sql += ')'
    if query:
        sql += ' AND instr(s.search,?)>0'
        args.append(normalize(query))
    if bbox:
        west,south,east,north = bbox
        sql += ' AND s.lon BETWEEN ? AND ? AND s.lat BETWEEN ? AND ?'
        args.extend([west,east,south,north])
    sql += ' ORDER BY s.name,s.id LIMIT ?'
    args.append(limit+1)
    found = [dict(r) for r in db.execute(sql,args)]
    return {'items':found[:limit], 'truncated':len(found)>limit, 'limit':limit}


def route_detail(db, route):
    found = db.execute('SELECT * FROM routes WHERE id=?',(route,)).fetchone()
    if not found:
        raise LookupError('Ligne inconnue')
    tracks = [json.loads(r[0]) for r in db.execute('SELECT s.coords FROM shapes s JOIN route_shapes rs ON rs.shape=s.id WHERE rs.route=?',(route,))]
    points = [dict(r) for r in db.execute('SELECT s.* FROM stops s JOIN stop_routes sr ON sr.stop=s.id WHERE sr.route=? ORDER BY s.name',(route,))]
    return {'route':dict(found), 'tracks':tracks, 'stops':points}


def active_services(db, date):
    stamp = date.strftime('%Y%m%d')
    active = {r['service'] for r in db.execute('SELECT * FROM calendar WHERE start<=? AND end>=?',(stamp,stamp)) if r['days'][date.weekday()] == '1'}
    for r in db.execute('SELECT * FROM exceptions WHERE date=?',(stamp,)):
        if r['type'] == 1:
            active.add(r['service'])
        elif r['type'] == 2:
            active.discard(r['service'])
    return active


def service_origin(date, tz):
    # GTFS : midi local moins douze heures écoulées, y compris les jours de DST.
    noon = datetime.combine(date,time(12),tzinfo=tz)
    return noon.timestamp() - 12*3600


def departures(db, stop, now=None, network='', horizon=86400,past=0,limit=20,services=None):
    if not db.execute('SELECT 1 FROM stops WHERE id=?',(stop,)).fetchone():
        raise LookupError('Arrêt inconnu')
    meta = metadata(db)
    if not meta['schedules']:
        return {'status':'not_installed','items':[], 'message':'Horaires non installés. La carte et les dessertes restent disponibles.'}
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        raise ValueError('Date sans fuseau horaire')
    start, end = now.timestamp()-past, now.timestamp()+horizon
    agencies = list(db.execute('SELECT DISTINCT a.id,a.timezone FROM agencies a JOIN routes r ON r.agency=a.id JOIN stop_routes sr ON sr.route=r.id WHERE sr.stop=?',(stop,)))
    result, any_service = [], False
    for agency in agencies:
        if network and agency['id'] != network:
            continue
        tz = ZoneInfo(agency['timezone'])
        local_date = now.astimezone(tz).date()
        # Ne présume pas que les heures GTFS s'arrêtent à 24:00 ou 48:00.
        lookback = int(meta['max_seconds']//86400)+1
        for offset in range(-lookback, 3):
            day = local_date+timedelta(days=offset)
            origin = service_origin(day,tz)
            lo,hi = max(0,int(start-origin)),int(end-origin)
            if hi < 0:
                continue
            if services is None:
                active = active_services(db,day)
            else:
                if day not in services: services[day]=active_services(db,day)
                active=services[day]
            any_service = any_service or bool(active)
            sql = '''SELECT x.*,t.service,t.route,t.headsign AS trip_headsign,
                     r.name AS line,r.color,r.mode,r.agency,s.name AS terminus
                     FROM times x JOIN trips t ON t.id=x.trip JOIN routes r ON r.id=t.route
                     LEFT JOIN stops s ON s.id=t.last_stop
                     WHERE x.stop=? AND x.departure BETWEEN ? AND ?
                     AND r.agency=? AND x.pickup!='1' AND x.sequence<t.last_sequence'''
            for r in db.execute(sql,(stop,lo,hi,agency['id'])):
                if r['service'] not in active:
                    continue
                stamp = origin+r['departure']
                if not start <= stamp <= end:
                    continue
                result.append({'trip':r['trip'],'service_date':day.strftime('%Y%m%d'),'sequence':r['sequence'],'agency':r['agency'],'route':r['route'],'line':r['line'],'color':r['color'],'destination':r['headsign'] or r['trip_headsign'] or r['terminus'] or 'Destination non renseignée','scheduled_at':datetime.fromtimestamp(stamp,tz).isoformat(),'timestamp':stamp,'kind':'scheduled','reservation_required':r['pickup'] in ('2','3')})
    result.sort(key=lambda r:r['timestamp'])
    # Aucune extrapolation au-delà du calendrier fourni.
    return {'status':'ok' if result else 'no_departures','items':result if limit is None else result[:limit], 'message':'Horaires théoriques sur les prochaines 24 h.' if result else 'Aucun départ théorique trouvé dans les prochaines 24 h ; vérifier la période de validité du réseau.'}


def direct_journeys(db, origin, destination, now=None, services=None, limit=12):
    if origin == destination:
        raise ValueError('Choisissez deux arrêts différents.')
    if not db.execute('SELECT 1 FROM stops WHERE id=?', (destination,)).fetchone():
        raise LookupError('Arrêt de destination inconnu.')
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='alighting'").fetchone():
        raise ValueError('Actualisez la base régionale pour calculer un trajet.')
    boardings = departures(db, origin, now, limit=None, services=services)
    arrivals = {}
    for row in db.execute("""SELECT x.trip,x.sequence, x.departure,
            CASE WHEN a.trip IS NULL THEN x.departure ELSE a.arrival END AS arrival,
            coalesce(a.dropoff,'0') AS dropoff
            FROM times x LEFT JOIN alighting a ON a.trip=x.trip AND a.sequence=x.sequence
            WHERE x.stop=? ORDER BY x.sequence""", (destination,)):
        arrivals.setdefault(row['trip'], []).append(row)
    result = []
    for leg in boardings['items']:
        for end in arrivals.get(leg['trip'], []):
            if end['sequence'] <= leg['sequence'] or end['dropoff']=='1' or end['arrival'] is None:
                continue
            zone = ZoneInfo('Europe/Paris')
            day = datetime.strptime(leg['service_date'], '%Y%m%d').date()
            arrival = service_origin(day, zone) + end['arrival']
            if arrival >= leg['timestamp']:
                result.append(dict(leg, arrival=datetime.fromtimestamp(arrival,zone).isoformat(),
                                   reservation_required=leg['reservation_required'] or end['dropoff'] in ('2','3')))
                break
    return {'items':result[:limit], 'message':boardings['message'] if boardings['status']=='not_installed' else 'Aucun trajet direct entre ces quais dans les prochaines 24 h.'}


def journeys(db, origin, destination, now=None):
    """Combine scheduled rides at a shared boarding point."""
    services = {}
    direct = direct_journeys(db, origin, destination, now,services)
    options = [dict(legs=[leg], change=None) for leg in direct['items']]
    changes = list(db.execute("""
        SELECT DISTINCT s.id,s.name,s.id AS board,s.name AS board_name,180 AS seconds FROM stop_routes first
        JOIN stop_routes mid ON mid.route=first.route
        JOIN stops s ON s.id=mid.stop
        WHERE first.stop=? AND s.id NOT IN (?,?)
        AND EXISTS (SELECT 1 FROM stop_routes last JOIN stop_routes onward
                    ON onward.route=last.route AND onward.stop=s.id
                    WHERE last.stop=? AND last.route!=first.route)
    """,(origin,origin,destination,destination)))
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='walks'").fetchone():
        changes.extend(db.execute("""SELECT DISTINCT a.id,a.name,b.id AS board,b.name AS board_name,w.seconds
          FROM stop_routes first JOIN stop_routes mid ON mid.route=first.route JOIN walks w ON w.a=mid.stop
          JOIN stops a ON a.id=w.a JOIN stops b ON b.id=w.b
          WHERE first.stop=? AND a.id!=? AND b.id!=? AND EXISTS
          (SELECT 1 FROM stop_routes dst JOIN stop_routes onward ON onward.route=dst.route WHERE dst.stop=? AND onward.stop=b.id)""",(origin,origin,destination,destination)))
    for change in changes:
        first = direct_journeys(db,origin,change['id'],now,services,None)['items']
        if not first:
            continue
        earliest = min(datetime.fromisoformat(x['arrival']) for x in first)+timedelta(seconds=change['seconds'])
        onward = direct_journeys(db,change['board'],destination,earliest,services,None)['items']
        for leg in first:
            ready = datetime.fromisoformat(leg['arrival']).timestamp()+change['seconds']
            next_leg = next((x for x in onward if x['timestamp']>=ready and
                             x['route']!=leg['route']),None)
            if next_leg:
                options.append(dict(legs=[leg,next_leg],change=dict(change)))
    options.sort(key=lambda x:(datetime.fromisoformat(x['legs'][-1]['arrival']),len(x['legs']),
                               -x['legs'][0]['timestamp']))
    unique = {}
    for option in options:
        key=tuple((leg['trip'],leg['service_date']) for leg in option['legs'])
        unique.setdefault(key,option)
    return {'items':list(unique.values())[:12],'message':'Aucun trajet direct ou avec un changement au même quai trouvé.'}


def address_journeys(db, origin, destination, now=None):
    """Snap two geocoded addresses to nearby transit stops and plan between them."""
    def nearby(point):
        lat,lon=point
        candidates=db.execute('''SELECT id,name,lat,lon FROM stops
          WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?''',
          (lat-.02,lat+.02,lon-.03,lon+.03))
        found=[]
        for stop in candidates:
            metres=round(111200*((stop['lat']-lat)**2+((stop['lon']-lon)*__import__('math').cos(__import__('math').radians(lat)))**2)**.5)
            if metres<=1500:found.append((metres,dict(stop)))
        return sorted(found,key=lambda row:row[0])[:3]
    starts,ends=nearby(origin),nearby(destination)
    results=[]
    for from_metres,from_stop in starts:
        for to_metres,to_stop in ends:
            if from_stop['id']==to_stop['id']:continue
            for option in journeys(db,from_stop['id'],to_stop['id'],now)['items']:
                option=dict(option,origin_walk=dict(name=from_stop['name'],metres=from_metres),
                            destination_walk=dict(name=to_stop['name'],metres=to_metres))
                results.append(option)
    results.sort(key=lambda option:datetime.fromisoformat(option['legs'][-1]['arrival']))
    unique={}
    for option in results:
        key=tuple((leg['trip'],leg['service_date']) for leg in option['legs'])
        unique.setdefault(key,option)
    return {'items':list(unique.values())[:8],
            'message':'Aucun arrêt desservi trouvé à moins de 1,5 km ou aucun horaire disponible entre les deux adresses.'}
