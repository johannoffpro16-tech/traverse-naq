"""Connecteur GraphQL GTFS d'OpenTripPlanner."""
import json
import math
import os
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo


def plan(db,q):
    url=os.getenv('TRAVERSE_OTP_URL')
    if not url:
        return 503,{'message':'OpenTripPlanner n’est pas démarré. Prépare le graphe régional puis lance le service OTP.'}
    points=[]
    has_coordinates=all(q.get(k) not in (None,'') for k in ('fromLat','fromLon','toLat','toLon'))
    if has_coordinates:
        for prefix in ('from','to'):
            lat,lon=float(q[prefix+'Lat']),float(q[prefix+'Lon'])
            if not (math.isfinite(lat) and math.isfinite(lon) and 42<=lat<=48 and -3<=lon<=4):
                raise ValueError('Coordonnées hors de Nouvelle-Aquitaine.')
            points.append(dict(lat=lat,lon=lon))
    else:
        for field in ('from','to'):
            stop=db.execute('SELECT lat,lon FROM stops WHERE id=?',(q.get(field,''),)).fetchone()
            if not stop: raise ValueError('Arrêt inconnu.')
            points.append(dict(lat=stop[0],lon=stop[1]))
    local=ZoneInfo('Europe/Paris')
    when=datetime.fromisoformat(q['at'].replace('Z','+00:00')).astimezone(local) if q.get('at') else datetime.now(local)
    query="""query Route($a:InputCoordinates!,$b:InputCoordinates!,$d:String!,$t:String!){
      plan(from:$a,to:$b,date:$d,time:$t,transportModes:[{mode:BICYCLE,qualifier:PARK},{mode:TRANSIT}],optimize:SAFE){
        itineraries{legs{mode startTime endTime from{name} to{name} legGeometry{points} route{shortName longName color}}}
      }}"""
    payload=dict(query=query,variables=dict(a=points[0],b=points[1],d=when.strftime('%Y-%m-%d'),t=when.strftime('%H:%M:%S')))
    try:
        req=urllib.request.Request(url,json.dumps(payload).encode(),{'Content-Type':'application/json'})
        with urllib.request.urlopen(req,timeout=18) as response:
            data=json.load(response)
        if data.get('errors'): raise ValueError()
        plan=data.get('data',{}).get('plan') or {}
        return 200,{'items':plan.get('itineraries') or [],'message':'Aucun itinéraire vélo et transports trouvé.'}
    except (OSError,ValueError,TypeError,KeyError):
        return 503,{'message':'Le moteur multimodal est indisponible.'}
