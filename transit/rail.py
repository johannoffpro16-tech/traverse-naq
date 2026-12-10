"""Ajouter les dessertes ferroviaires proches du réseau régional à une base neuve."""
import json
import math
import sqlite3
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from .gtfs import import_feed

SOURCE = 'https://transport.data.gouv.fr/datasets/horaires-sncf'


def merge(database, rail):
    with sqlite3.connect(database) as db:
        db.execute('ATTACH DATABASE ? AS rail',(str(rail),))
        db.execute('BEGIN')
        db.execute('CREATE TABLE IF NOT EXISTS walks(a TEXT,b TEXT,seconds INTEGER,PRIMARY KEY(a,b)) WITHOUT ROWID')
        db.execute('CREATE TEMP TABLE stations(id TEXT PRIMARY KEY)')
        for sid,lat,lon in db.execute('SELECT DISTINCT s.id,s.lat,s.lon FROM rail.stops s JOIN rail.stop_routes sr ON sr.stop=s.id JOIN rail.routes r ON r.id=sr.route WHERE r.mode=2'):
            for stop,y,x in db.execute('SELECT id,lat,lon FROM stops WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?', (lat-.009,lat+.009,lon-.014,lon+.014)):
                metres=111200*math.hypot(lat-y,(lon-x)*math.cos(math.radians(lat)))
                if metres<=750:
                    db.execute('INSERT OR IGNORE INTO stations VALUES(?)',(sid,))
                if metres<=200:
                    duration=180+math.ceil(metres*1.6)
                    db.executemany('INSERT OR IGNORE INTO walks VALUES(?,?,?)',[(sid,stop,duration),(stop,sid,duration)])
        queries=[
            "INSERT INTO agencies VALUES('SNCF:Rail','SNCF Voyageurs · trains','Europe/Paris','https://www.sncf-voyageurs.com')",
            'INSERT INTO stops SELECT * FROM rail.stops WHERE id IN stations',
            'INSERT INTO stop_routes SELECT sr.* FROM rail.stop_routes sr JOIN rail.routes r ON r.id=sr.route WHERE r.mode=2 AND sr.stop IN stations',
            "INSERT INTO routes SELECT id,'SNCF:Rail',name,description,mode,color,text_color FROM rail.routes WHERE mode=2 AND id IN (SELECT route FROM stop_routes WHERE stop IN stations)",
            "INSERT INTO trips SELECT id,route,'SNCF:'||service,headsign,last_sequence,last_stop FROM rail.trips WHERE route IN (SELECT id FROM routes WHERE agency='SNCF:Rail')",
            'INSERT INTO times SELECT t.* FROM rail.times t JOIN trips j ON j.id=t.trip WHERE t.stop IN stations',
            'INSERT INTO alighting SELECT a.* FROM rail.alighting a JOIN trips j ON j.id=a.trip',
            "INSERT INTO exceptions SELECT 'SNCF:'||service,date,type FROM rail.exceptions",
            "INSERT INTO calendar SELECT 'SNCF:'||service,start,end,days FROM rail.calendar",
            'CREATE INDEX IF NOT EXISTS exceptions_date ON exceptions(date)'
        ]
        for query in queries:
            db.execute(query)
        db.execute("INSERT OR REPLACE INTO metadata VALUES('rail_source',?)",(json.dumps(SOURCE),))
        print('Quais ferroviaires importés',db.execute('SELECT count(*) FROM stations').fetchone()[0])


if __name__=='__main__':
    with TemporaryDirectory() as folder:
        rail=Path(folder)/'rail.sqlite'
        import_feed(Path(sys.argv[1]),rail,True,SOURCE)
        merge(Path(sys.argv[2]),rail)
