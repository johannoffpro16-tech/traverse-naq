"""SIRI 2.0/SOAP régional : ET, SM, VM et SX, avec quota partagé.

Le fournisseur peut concaténer une enveloppe par dataset dans une seule réponse.
Le décodeur accepte ces fragments, mais exige une véritable livraison SIRI.
Une réponse HTTP 200 ne constitue jamais, à elle seule, une donnée exploitable.
"""
from datetime import datetime,timezone
import json
import os
from pathlib import Path
import re
import time
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape
from .transport import FetchError

S='http://www.siri.org.uk/siri'
N={'s':S}


def text(node,path,default=''):
    return node.findtext(path,default,N).strip()


def stamp(value):
    if not value:return None
    # Certains producteurs utilisent des nanosecondes ; Python 3.9 accepte au
    # maximum six décimales. Cette réduction conserve la précision à la microseconde.
    value=re.sub(r'(\.\d{6})\d+',r'\1',value)
    try:date=datetime.fromisoformat(value.replace('Z','+00:00'))
    except ValueError:return None
    if date.tzinfo is None:return None
    return date.timestamp()


def documents(data):
    if len(data)>32*1024*1024 or b'<!DOCTYPE' in data.upper() or b'<!ENTITY' in data.upper():
        raise FetchError('invalid_response','XML refusé ou trop volumineux.')
    clean=re.sub(br'<\?xml[^?]*\?>',b'',data)
    try:
        root=ET.fromstring(b'<Documents>'+clean+b'</Documents>')
    except ET.ParseError:
        raise FetchError('invalid_response','Réponse XML inexploitable.') from None
    return root


def delivery(data,kind,now=None):
    root=documents(data)
    deliveries=root.findall('.//s:'+kind+'Delivery',N)
    if not deliveries:
        raise FetchError('invalid_response','Le fournisseur n’a pas renvoyé la livraison demandée.')
    good=[]
    errors=[]
    now=now or time.time()
    for d in deliveries:
        error=d.find('s:ErrorCondition',N)
        if error is not None:
            errors.append(' '.join(t.strip() for t in error.itertext() if t.strip()));continue
        if text(d,'s:Status').lower()=='false':
            errors.append('Statut SIRI négatif');continue
        observed=stamp(text(d,'s:ResponseTimestamp'))
        if not observed or not -60<=now-observed<=180:
            continue
        good.append((d,observed))
    if not good:
        if errors:raise FetchError('provider_error','Le fournisseur signale une erreur SIRI.')
        raise FetchError('stale','Les données SIRI sont anciennes ou non datées.')
    return good


def route_ref(value,routes):
    if value in routes:return value
    # Variante de référence effectivement produite par l'agrégateur NAM.
    if value.endswith(':LOC') and value[:-4] in routes:return value[:-4]
    return None


def trip_ref(value):
    if value.endswith(':LOC'):value=value[:-4]
    return value.replace(':ServiceJourney:',':VehicleJourney:')


def decode_calls(data,kind,routes,now=None):
    result=[]
    for d,observed in delivery(data,kind,now):
        if kind=='EstimatedTimetable':
            journeys=[(j,j.findall('s:EstimatedCalls/s:EstimatedCall',N)) for j in d.findall('.//s:EstimatedVehicleJourney',N)]
        else:
            journeys=[]
            for visit in d.findall('s:MonitoredStopVisit',N):
                j=visit.find('s:MonitoredVehicleJourney',N)
                if j is not None:journeys.append((j,j.findall('s:MonitoredCall',N)))
        for j,calls in journeys:
            route=route_ref(text(j,'s:LineRef'),routes)
            if not route or text(j,'s:Monitored').lower() not in ('true','1'):
                continue
            framed=text(j,'s:FramedVehicleJourneyRef/s:DatedVehicleJourneyRef') or text(j,'s:DatedVehicleJourneyRef')
            trip=trip_ref(framed)
            if ':' not in trip and trip:trip=route.split(':')[0]+':VehicleJourney:'+trip
            cancelled=text(j,'s:Cancellation').lower() in ('true','1')
            for c in calls:
                target=text(c,'s:StopPointRef')
                expected=stamp(text(c,'s:ExpectedDepartureTime') or text(c,'s:ExpectedArrivalTime'))
                aimed=stamp(text(c,'s:AimedDepartureTime') or text(c,'s:AimedArrivalTime'))
                if not target or (expected is None and not cancelled):continue
                kind_value='cancelled' if cancelled else 'skipped' if text(c,'s:DepartureStatus') in ('cancelled','notExpected') else 'realtime'
                result.append({'stop_id':target,'trip':trip,'route':route,'agency':routes[route]['agency'],'destination':text(j,'s:DestinationName'),'aimed':aimed,'timestamp':expected if expected is not None else aimed,'kind':kind_value,'observed_at':observed,'time_kind':'departure' if text(c,'s:ExpectedDepartureTime') else 'arrival','source_id':'nam-siri','sequence':int(text(c,'s:Order')) if text(c,'s:Order').isdigit() else None})
    return result


def decode_vehicles(data,routes,now=None):
    now=now or time.time();vehicles=[]
    for d,response in delivery(data,'VehicleMonitoring',now):
        for activity in d.findall('s:VehicleActivity',N):
            observed=stamp(text(activity,'s:RecordedAtTime'))
            valid=stamp(text(activity,'s:ValidUntilTime'))
            if not observed or not -60<=now-observed<=180 or (valid is not None and valid<now):continue
            j=activity.find('s:MonitoredVehicleJourney',N)
            if j is None or text(j,'s:Monitored').lower() not in ('true','1'):continue
            rid=route_ref(text(j,'s:LineRef'),routes)
            if not rid:continue
            location=j.find('s:VehicleLocation',N)
            if location is None:continue
            try:lat,lon=float(text(location,'s:Latitude')),float(text(location,'s:Longitude'))
            except ValueError:continue
            if not -90<=lat<=90 or not -180<=lon<=180:continue
            ref=text(j,'s:VehicleRef') or text(activity,'s:ItemIdentifier')
            if not ref:continue
            route=routes[rid]
            try:bearing=float(text(j,'s:Bearing'))
            except ValueError:bearing=None
            vehicles.append({'id':'nam:'+ref,'vehicle_label':None,'destination':text(j,'s:DestinationName') or None,'trip_id':trip,'network':route['agency'],'route':rid,'line':route['name'],'mode':route['mode'],'color':route['color'],'lat':lat,'lon':lon,'timestamp':observed,'bearing':bearing,'speed':None})
    return vehicles


def decode_alerts(data,routes,now=None):
    now=now or time.time();items=[]
    for d,response in delivery(data,'SituationExchange',now):
        for situation in d.findall('.//s:PtSituationElement',N):
            if text(situation,'s:Progress') in ('closed','closing'):continue
            periods=situation.findall('s:ValidityPeriod',N)
            if periods and not any((stamp(text(p,'s:StartTime')) or 0)<=now<(stamp(text(p,'s:EndTime')) or float('inf')) for p in periods):continue
            agencies=set()
            for ref in situation.findall('.//s:LineRef',N):
                rid=route_ref(ref.text or '',routes)
                if rid:agencies.add(routes[rid]['agency'])
            if not agencies:continue
            title=text(situation,'s:Summary') or text(situation,'s:Description') or 'Information du réseau'
            description=text(situation,'s:Description')
            for agency in agencies:items.append({'id':'nam:'+text(situation,'s:SituationNumber'),'network':agency,'title':title,'description':description})
    return items


class Siri:
    def __init__(self,path,transport):
        self.config=json.loads(Path(path).read_text(encoding='utf-8'))
        self.transport=transport
        self.networks={n for group in self.config['networks'].values() for n in group}
        self.reports={}
        self.wire_routes={}

    def request(self,kind,route=None,stop=None,agencies=None):
        operations={'EstimatedTimetable':'GetEstimatedTimetable','VehicleMonitoring':'GetVehicleMonitoring','SituationExchange':'GetSituationExchange','StopMonitoring':'GetStopMonitoring'}
        method=operations[kind]
        now=datetime.now(timezone.utc).isoformat()
        fields='<s:PreviewInterval>PT2H</s:PreviewInterval>' if kind in ('EstimatedTimetable','SituationExchange') else '<s:LineRef>'+escape(route or '')+'</s:LineRef>' if kind=='VehicleMonitoring' else '<s:MonitoringRef>'+escape(stop or '')+'</s:MonitoringRef><s:PreviewInterval>PT2H</s:PreviewInterval>'
        body=('<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:w="http://wsdl.siri.org.uk" xmlns:s="'+S+'"><soap:Body><w:'+method+'><ServiceRequestInfo><s:RequestTimestamp>'+now+'</s:RequestTimestamp><s:RequestorRef>Traverse</s:RequestorRef></ServiceRequestInfo><Request version="2.0"><s:RequestTimestamp>'+now+'</s:RequestTimestamp>'+fields+'</Request><RequestExtension/></w:'+method+'></soap:Body></soap:Envelope>').encode()
        datasets=[d for d,ids in self.config['networks'].items() if agencies is None or set(ids)&set(agencies)]
        headers={'Content-Type':'text/xml; charset=utf-8','SOAPAction':method,'datasetId':','.join(datasets)}
        key=os.environ.get('TRAVERSE_OKINA_API_KEY')
        if key:headers['X-Gravitee-Api-Key']=key
        identity=kind+':'+(route or '')+':'+(stop or '')+':'+','.join(datasets)
        return self.transport.get(self.config['endpoint'],ttl=75 if kind!='StopMonitoring' else 30,method='POST',body=body,headers=headers,bucket='nam-siri',interval=10 if key else 31,limit=32*1024*1024,identity=identity)

    def departures(self,items,stop,agencies,routes,now):
        if not agencies & self.networks:return items,[]
        report={'id':'nam-siri','name':'Nouvelle-Aquitaine Mobilités · SIRI','source_page':self.config['source_page'],'matched':0}
        try:
            data=self.request('EstimatedTimetable',agencies=agencies)
            parsed=documents(data)
            for ref in parsed.findall('.//s:LineRef',N):
                rid=route_ref(ref.text or '',routes)
                if rid:self.wire_routes[rid]=ref.text
            calls=[c for c in decode_calls(data,'EstimatedTimetable',routes,now) if c['stop_id']==stop and c['agency'] in agencies]
            # SM sert de recours ponctuel aux réseaux sans livraison ET exploitable.
            if not calls:
                try:
                    sm=self.request('StopMonitoring',stop=stop,agencies=agencies)
                    calls=[c for c in decode_calls(sm,'StopMonitoring',routes,now) if c['stop_id']==stop and c['agency'] in agencies]
                except FetchError as error:
                    report.update(status=error.status,message=error.message,retry_after=error.retry_after)
            report.setdefault('status','ok')
        except FetchError as error:
            report.update(status=error.status,message=error.message,retry_after=error.retry_after)
            self.reports['departures']=report
            return items,[report]
        for call in calls:
            if call['timestamp'] is None or not now<=call['timestamp']<=now+86400:continue
            exact=[i for i,r in enumerate(items) if r['route']==call['route'] and call['trip'] and r['trip']==call['trip'] and call['aimed'] is not None and r.get('scheduled_at') and abs(datetime.fromisoformat(r['scheduled_at']).timestamp()-call['aimed'])<1]
            matches=exact or [i for i,r in enumerate(items) if r['route']==call['route'] and call['aimed'] is not None and r.get('scheduled_at') and abs(datetime.fromisoformat(r['scheduled_at']).timestamp()-call['aimed'])<1]
            if len(matches)==1 and items[matches[0]]['kind']!='scheduled':continue
            route=routes[call['route']]
            value={'trip':call['trip'],'service_date':datetime.fromtimestamp(call['timestamp'],timezone.utc).strftime('%Y%m%d'),'sequence':call['sequence'],'stop_id':stop,'agency':call['agency'],'route':call['route'],'line':route['name'],'color':route['color'],'destination':call['destination'] or route['description'],'scheduled_at':datetime.fromtimestamp(call['aimed'],timezone.utc).isoformat() if call['aimed'] is not None else None,'timestamp':call['timestamp'],'kind':call['kind'],'expected_at':datetime.fromtimestamp(call['timestamp'],timezone.utc).isoformat() if call['kind']=='realtime' else None,'delay_seconds':call['timestamp']-call['aimed'] if call['aimed'] is not None else None,'reservation_required':False,'source_id':'nam-siri','observed_at':call['observed_at'],'time_kind':call['time_kind'],'additional':len(matches)!=1}
            if len(matches)==1:
                items[matches[0]]=dict(items[matches[0]],**{k:v for k,v in value.items() if k not in ('trip','service_date','sequence','scheduled_at')})
            elif not any(r['trip']==value['trip'] and r['route']==value['route'] and abs(r['timestamp']-value['timestamp'])<1 for r in items):
                items.append(value)
            report['matched']+=1
        self.reports['departures']=report
        return items,[report]

    def vehicles(self,routes,network='',route=''):
        if network and network not in self.networks:return {'status':'not_configured','sources':[],'vehicles':[]}
        report={'id':'nam-siri','name':'Positions SIRI régionales','network_id':network,'source_page':self.config['source_page']}
        if not route or route not in routes:
            report.update(status='select_line',message='Sélectionnez une ligne pour interroger ses positions SIRI.')
            return {'status':'select_line','sources':[report],'vehicles':[]}
        if routes[route]['agency'] not in self.networks:
            return {'status':'not_configured','sources':[],'vehicles':[]}
        try:
            if route not in self.wire_routes:
                parsed=documents(self.request('EstimatedTimetable',agencies={routes[route]['agency']}))
                for ref in parsed.findall('.//s:LineRef',N):
                    rid=route_ref(ref.text or '',routes)
                    if rid:self.wire_routes[rid]=ref.text
            if route not in self.wire_routes:
                raise FetchError('no_reference','Aucune référence temps réel observée pour cette ligne.')
            data=self.request('VehicleMonitoring',route=self.wire_routes[route],agencies={routes[route]['agency']})
            vehicles=decode_vehicles(data,routes)
            if network:vehicles=[v for v in vehicles if v['network']==network]
            report.update(status='ok',vehicles_count=len(vehicles))
        except FetchError as error:
            report.update(status=error.status,message=error.message,retry_after=error.retry_after);vehicles=[]
        self.reports['vehicles']=report
        return {'status':report['status'],'sources':[report],'vehicles':vehicles}

    def alerts(self,routes,network=''):
        if network and network not in self.networks:return {'status':'not_configured','sources':[],'items':[]}
        report={'id':'nam-siri','name':'Perturbations SIRI régionales','network_id':network,'source_page':self.config['source_page']}
        try:
            data=self.request('SituationExchange')
            items=decode_alerts(data,routes)
            if network:items=[v for v in items if v['network']==network]
            report.update(status='ok',items_count=len(items))
        except FetchError as error:
            report.update(status=error.status,message=error.message,retry_after=error.retry_after);items=[]
        self.reports['alerts']=report
        return {'status':report['status'],'sources':[report],'items':items}
