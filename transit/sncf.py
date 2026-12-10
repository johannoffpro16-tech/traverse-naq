"""Lecture des livraisons SIRI Lite SNCF, alternatives aux deux flux GTFS-RT."""
from .siri import N, delivery, stamp, text


def apply_estimates(data, rows, stop, now):
    station = stop.rsplit('-', 1)[-1]
    matches = {}
    for row in rows:
        if row['agency'] == 'SNCF:Rail' and row['kind'] == 'scheduled':
            key = row['route'], row['destination'], row['timestamp']
            matches.setdefault(key, []).append(row)
    count = 0
    for frame, observed in delivery(data, 'EstimatedTimetable', now):
        for journey in frame.findall('.//s:EstimatedVehicleJourney', N):
            if text(journey,'s:Monitored').lower() != 'true':
                continue
            line = text(journey,'s:LineRef')
            train = text(journey,'s:TrainNumbers/s:TrainNumberRef')
            for call in journey.findall('s:EstimatedCalls/s:EstimatedCall', N):
                if text(call,'s:StopPointRef') != 'FR:ScheduledStopPoint::'+station:
                    continue
                aimed = stamp(text(call,'s:AimedDepartureTime'))
                expected = stamp(text(call,'s:ExpectedDepartureTime'))
                candidates = matches.get((line,train,aimed), [])
                if len(candidates)!=1 or candidates[0]['kind']!='scheduled':
                    continue
                row = candidates[0]
                if text(journey,'s:Cancellation').lower()=='true':
                    row.update(kind='cancelled',expected_at=None)
                elif text(call,'s:DepartureStatus') in ('cancelled','notExpected'):
                    row.update(kind='skipped',expected_at=None)
                elif expected is not None:
                    row.update(kind='realtime',timestamp=expected,expected_at=text(call,'s:ExpectedDepartureTime'),
                               delay_seconds=expected-aimed,time_kind='departure')
                else:
                    continue
                row.update(source_id='sncf-siri',observed_at=observed)
                count+=1
    return count


def french(node, tag):
    return next((element.text or '' for element in node.findall('s:'+tag,N)
                 if element.get('{http://www.w3.org/XML/1998/namespace}lang','').lower()=='fr'), '')


def situations(data, now):
    items=[]
    for frame, observed in delivery(data,'SituationExchange',now):
        for situation in frame.findall('.//s:PtSituationElement',N):
            if text(situation,'s:Progress')!='published':
                continue
            periods=situation.findall('s:ValidityPeriod',N)
            if not any((stamp(text(p,'s:StartTime')) or 0)<=now<(stamp(text(p,'s:EndTime')) or float('inf')) for p in periods):
                continue
            items.append(dict(id='sncf:'+text(situation,'s:SituationNumber'),network='SNCF:Rail',
                              title=french(situation,'Summary'),description=french(situation,'Description')))
    return dict(status='ok',items=items)
