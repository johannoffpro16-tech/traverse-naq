"""Observations éphémères, une seule position par partage, sans historique."""
import math
import re
import time
from threading import Lock


class Community:
    def __init__(self):
        self.rows = {}
        self.lock = Lock()

    def update(self, db, data):
        key = data.get('token', '')
        if not isinstance(key,str) or not re.fullmatch('[a-f0-9]{32}',key):
            raise ValueError('Partage invalide.')
        with self.lock:
            self.clean()
            if data.get('stop') is True:
                self.rows.pop(key,None)
                return
            trip = data.get('trip','')
            course = db.execute('SELECT r.name,r.agency,r.id FROM trips t JOIN routes r ON r.id=t.route WHERE t.id=?',(trip,)).fetchone()
            level = data.get('level','')
            if not course or level not in ('','Places assises','Debout','Complet'):
                raise ValueError('Course ou affluence invalide.')
            lat,lon = data.get('lat'),data.get('lon')
            if lat is not None or lon is not None:
                if not all(type(v) in (float,int) for v in (lat,lon)) or not (42<lat<48 and -3<lon<4):
                    raise ValueError('Position hors zone.')
                lat,lon=round(lat,3),round(lon,3)
            elif not level:
                raise ValueError('Observation vide.')
            if key not in self.rows and len(self.rows)>=4096:
                raise ValueError('Service occupé.')
            self.rows[key]=dict(trip=trip,line=course[0],network=course[1],route=course[2],level=level,lat=lat,lon=lon,at=int(time.time()))

    def clean(self):
        cutoff=time.time()-120
        self.rows={k:v for k,v in self.rows.items() if v['at']>=cutoff}

    def read(self, network):
        with self.lock:
            self.clean()
            return [r for r in self.rows.values() if not network or network==r['network']]
