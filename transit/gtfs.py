"""Import GTFS en flux, identifiants conservés, remplacement atomique de la base."""
import argparse
from array import array
import csv
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unicodedata
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_URL = 'https://www.pigma.org/public/opendata/nouvelle_aquitaine_mobilites/publication/naq-aggregated-gtfs.zip'
SOURCE_PAGE = 'https://transport.data.gouv.fr/datasets/arrets-horaires-et-parcours-theoriques-des-reseaux-nva-mobilite-agreges-1'


def normalize(value):
    return ''.join(c for c in unicodedata.normalize('NFKD', value.casefold()) if not unicodedata.combining(c))


def seconds(value):
    if not value:
        return None
    h, m, s = map(int, value.split(':'))
    if h < 0 or not 0 <= m < 60 or not 0 <= s < 60:
        raise ValueError('Heure GTFS incorrecte')
    return h * 3600 + m * 60 + s


def rows(zf, name, optional=False):
    if optional and name not in zf.namelist():
        return
    with io.TextIOWrapper(zf.open(name), encoding='utf-8-sig', newline='') as f:
        yield from csv.DictReader(f)


def simplify(points, tolerance=0.00010):
    """Douglas-Peucker itératif ; coordonnées en degrés, uniquement pour l'affichage."""
    if len(points) < 3:
        return points
    keep = {0, len(points) - 1}
    stack = [(0, len(points) - 1)]
    while stack:
        start, end = stack.pop()
        ax, ay = points[start]
        bx, by = points[end]
        dx, dy = bx - ax, by - ay
        norm = dx * dx + dy * dy
        farthest, maximum = None, tolerance * tolerance
        for i in range(start + 1, end):
            x, y = points[i]
            t = max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / norm)) if norm else 0
            dist = (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2
            if dist > maximum:
                farthest, maximum = i, dist
        if farthest is not None:
            keep.add(farthest)
            stack.extend([(start, farthest), (farthest, end)])
    return [points[i] for i in sorted(keep)]


SCHEMA = '''
CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE agencies(id TEXT PRIMARY KEY, name TEXT, timezone TEXT, url TEXT);
CREATE TABLE routes(id TEXT PRIMARY KEY, agency TEXT, name TEXT, description TEXT, mode INTEGER, color TEXT, text_color TEXT);
CREATE INDEX routes_agency ON routes(agency);
CREATE TABLE stops(id TEXT PRIMARY KEY, name TEXT, search TEXT, lat REAL, lon REAL, parent TEXT, accessible TEXT);
CREATE INDEX stops_bbox ON stops(lat, lon);
CREATE TABLE stop_routes(stop TEXT, route TEXT, PRIMARY KEY(stop,route)) WITHOUT ROWID;
CREATE INDEX stop_routes_route ON stop_routes(route,stop);
CREATE TABLE shapes(id TEXT PRIMARY KEY, coords TEXT);
CREATE TABLE route_shapes(route TEXT, shape TEXT, PRIMARY KEY(route,shape)) WITHOUT ROWID;
CREATE TABLE trips(id TEXT PRIMARY KEY, route TEXT, service TEXT, headsign TEXT, last_sequence INTEGER, last_stop TEXT);
CREATE TABLE alighting(trip TEXT, sequence INTEGER, arrival INTEGER, dropoff TEXT, PRIMARY KEY(trip,sequence)) WITHOUT ROWID;
CREATE TABLE times(stop TEXT, trip TEXT, departure INTEGER, sequence INTEGER, pickup TEXT, headsign TEXT);
CREATE TABLE calendar(service TEXT PRIMARY KEY, start TEXT, end TEXT, days TEXT);
CREATE TABLE exceptions(service TEXT, date TEXT, type INTEGER, PRIMARY KEY(service,date)) WITHOUT ROWID;
'''


def import_feed(archive, target, schedules=False, source=SOURCE_PAGE):
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(prefix='import-', suffix='.sqlite', dir=target.parent)
    os.close(fd)
    db = sqlite3.connect(temp)
    try:
        db.execute('PRAGMA journal_mode=OFF')
        db.execute('PRAGMA synchronous=OFF')
        db.executescript(SCHEMA)
        with zipfile.ZipFile(archive) as z:
            if schedules and any(rows(z, 'frequencies.txt', True)):
                raise ValueError('frequencies.txt présent : import des horaires par fréquence non pris en charge ; utiliser le mode carte.')
            print('Réseaux, lignes, arrêts…', flush=True)
            agencies = list(rows(z, 'agency.txt'))
            db.executemany('INSERT INTO agencies VALUES(?,?,?,?)', [(r.get('agency_id', ''), r['agency_name'], r['agency_timezone'], r.get('agency_url', '')) for r in agencies])
            agency_default = agencies[0].get('agency_id', '') if len(agencies) == 1 else None
            routes = list(rows(z, 'routes.txt'))
            db.executemany('INSERT INTO routes VALUES(?,?,?,?,?,?,?)', [(r['route_id'], r.get('agency_id') or agency_default, r.get('route_short_name') or r['route_id'], r.get('route_long_name', ''), int(r['route_type']), r.get('route_color') or '11695F', r.get('route_text_color') or 'FFFFFF') for r in routes])
            stop_ids = set()
            for r in rows(z, 'stops.txt'):
                if r.get('location_type', '0') not in ('', '0'):
                    continue
                try:
                    lat, lon = float(r['stop_lat']), float(r['stop_lon'])
                    if not -90 <= lat <= 90 or not -180 <= lon <= 180:
                        raise ValueError('Coordonnées hors limites')
                except (ValueError, KeyError) as error:
                    raise ValueError('Coordonnées invalides pour ' + r['stop_id']) from error
                stop_ids.add(r['stop_id'])
                db.execute('INSERT INTO stops VALUES(?,?,?,?,?,?,?)', (r['stop_id'], r['stop_name'], normalize(r['stop_name']), lat, lon, r.get('parent_station', ''), r.get('wheelchair_boarding', '0')))
            trip_routes, route_shapes = {}, set()
            for r in rows(z, 'trips.txt'):
                trip_routes[r['trip_id']] = r['route_id']
                if r.get('shape_id'):
                    route_shapes.add((r['route_id'], r['shape_id']))
                if schedules:
                    db.execute('INSERT INTO trips VALUES(?,?,?,?,?,?)', (r['trip_id'], r['route_id'], r['service_id'], r.get('trip_headsign', ''), -1, ''))
            db.executemany('INSERT INTO route_shapes VALUES(?,?)', route_shapes)
            print('Index des dessertes' + (' et horaires…' if schedules else '…'), flush=True)
            links, last_stops, batch, max_seconds, skipped_times = set(), {}, [], 0, 0
            for r in rows(z, 'stop_times.txt'):
                route = trip_routes.get(r['trip_id'])
                if route is None:
                    raise ValueError('Course inconnue : ' + r['trip_id'])
                if r['stop_id'] not in stop_ids:
                    continue
                links.add((r['stop_id'], route))
                if schedules:
                    seq = int(r['stop_sequence'])
                    if seq > last_stops.get(r['trip_id'], (-1, ''))[0]:
                        last_stops[r['trip_id']] = (seq, r['stop_id'])
                    # Les heures manquantes ne sont pas inventées ni interpolées.
                    dep = seconds(r.get('departure_time') or r.get('arrival_time'))
                    if dep is None:
                        skipped_times += 1
                        continue
                    max_seconds = max(max_seconds, dep)
                    arrival = seconds(r.get("arrival_time"))
                    dropoff = r.get("drop_off_type") or "0"
                    if arrival != dep or dropoff != "0":
                        db.execute("INSERT OR REPLACE INTO alighting VALUES(?,?,?,?)", (r["trip_id"], seq, arrival, dropoff))
                    batch.append((r['stop_id'], r['trip_id'], dep, seq, r.get('pickup_type') or '0', r.get('stop_headsign', '')))
                    if len(batch) == 20000:
                        db.executemany('INSERT INTO times VALUES(?,?,?,?,?,?)', batch)
                        batch.clear()
            db.executemany('INSERT INTO stop_routes VALUES(?,?)', links)
            if schedules:
                db.executemany('INSERT INTO times VALUES(?,?,?,?,?,?)', batch)
                db.executemany('UPDATE trips SET last_sequence=?,last_stop=? WHERE id=?', [(seq, stop, trip) for trip, (seq, stop) in last_stops.items()])
            calendar = list(rows(z, 'calendar.txt', True))
            weekdays = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday']
            db.executemany('INSERT INTO calendar VALUES(?,?,?,?)', [(r['service_id'], r['start_date'], r['end_date'], ''.join(r[x] for x in weekdays)) for r in calendar])
            exceptions = list(rows(z, 'calendar_dates.txt', True))
            db.executemany('INSERT INTO exceptions VALUES(?,?,?)', [(r['service_id'],r['date'],int(r['exception_type'])) for r in exceptions])
            dates = [r['end_date'] for r in calendar] + [r['date'] for r in exceptions if r['exception_type'] == '1']
            print('Tracés cartographiques…', flush=True)
            wanted = {s for _, s in route_shapes}
            shapes = {}
            for r in rows(z, 'shapes.txt', True):
                if r['shape_id'] in wanted:
                    shapes.setdefault(r['shape_id'], array('d')).extend([int(r['shape_pt_sequence']),float(r['shape_pt_lat']),float(r['shape_pt_lon'])])
            for sid, flat in shapes.items():
                points = [(a,b) for _, a,b in sorted(zip(flat[::3],flat[1::3],flat[2::3]))]
                db.execute('INSERT INTO shapes VALUES(?,?)', (sid, json.dumps(simplify(points), separators=(',', ':'))))
            if schedules:
                print('Indexation des passages…', flush=True)
                db.execute('CREATE INDEX times_stop_departure ON times(stop,departure)')
            sha = hashlib.sha256()
            with open(archive, 'rb') as f:
                for block in iter(lambda: f.read(1024 * 1024), b''):
                    sha.update(block)
            meta = {'imported_at':datetime.now(timezone.utc).isoformat(), 'source':source, 'source_sha256':sha.hexdigest(), 'schedules':schedules, 'max_seconds':max_seconds, 'skipped_times':skipped_times, 'valid_until':max(dates) if dates else None, 'licence':'ODbL-1.0 ; conditions particulières du producteur', 'coverage':'Réseaux présents dans les sources importées. TER non inclus dans la source régionale initiale.'}
            db.executemany('INSERT INTO metadata VALUES(?,?)', [(k,json.dumps(v)) for k,v in meta.items()])
            db.commit()
            if db.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
                raise ValueError('Échec du contrôle SQLite')
        db.close()
        os.replace(temp, target)
        print('Base prête : ' + str(target), flush=True)
    except BaseException:
        db.close()
        Path(temp).unlink(missing_ok=True)
        raise


def main():
    p = argparse.ArgumentParser(description='Import régional Traverse')
    p.add_argument('--zip', type=Path, help='Archive GTFS locale ; sinon téléchargement officiel')
    p.add_argument('--database', type=Path, default=ROOT/'data'/'region.sqlite')
    p.add_argument('--schedules', action='store_true', help='Inclure tous les horaires (plus volumineux)')
    p.add_argument('--url', default=DEFAULT_URL)
    p.add_argument('--source-page', default=SOURCE_PAGE)
    a = p.parse_args()
    if a.zip:
        import_feed(a.zip, a.database, a.schedules, a.source_page)
    else:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'feed.zip'
            request = urllib.request.Request(a.url, headers={'User-Agent':'Traverse/0.1 (GTFS importer)'})
            with urllib.request.urlopen(request, timeout=90) as r, path.open('wb') as f:
                for block in iter(lambda:r.read(1024*1024), b''):
                    f.write(block)
            import_feed(path, a.database, a.schedules, a.source_page)


if __name__ == '__main__':
    main()
