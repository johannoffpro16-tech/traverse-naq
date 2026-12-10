"""Transitous/MOTIS journey planning with cautious local real-time matching."""
from datetime import date, datetime, timezone
import json
import math
import os
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

from . import store


BASE_URL = os.environ.get('TRAVERSE_MOTIS_BASE_URL', 'https://api.transitous.org').rstrip('/')
SOURCES_URL = 'https://transitous.org/sources/'


def _id_candidates(value):
    """Try the full MOTIS id and every delimiter-bounded suffix.

    MOTIS v6 can include date, time and feed namespace before the GTFS id, so
    cutting only at the first underscore loses the actual trip id. A suffix is
    accepted only after an exact lookup in our GTFS or validated alias table.
    """
    if not isinstance(value, str) or not value:
        return []
    result = [value]
    result.extend(value[index + 1:] for index, char in enumerate(value)
                  if char == '_' and index + 1 < len(value))
    return list(dict.fromkeys(result))


def _resolve_trip(db, value, aliases):
    found = set()
    for candidate in _id_candidates(value):
        row = db.execute('SELECT id FROM trips WHERE id=?', (candidate,)).fetchone()
        if row:
            found.add(row['id'])
        for mapping in aliases.values():
            found.update(t for t in mapping.get('trips', {}).get(candidate, [])
                         if db.execute('SELECT 1 FROM trips WHERE id=?', (t,)).fetchone())
    return next(iter(found)) if len(found) == 1 else None


def _resolve_stop(db, value, aliases):
    found = set()
    for candidate in _id_candidates(value):
        row = db.execute('SELECT id FROM stops WHERE id=?', (candidate,)).fetchone()
        if row:
            found.add(row['id'])
        for mapping in aliases.values():
            local = mapping.get('stops', {}).get(candidate)
            if local and db.execute('SELECT 1 FROM stops WHERE id=?', (local,)).fetchone():
                found.add(local)
    return next(iter(found)) if len(found) == 1 else None


def _as_datetime(value):
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=ZoneInfo('Europe/Paris'))
        return dt
    except (AttributeError, TypeError, ValueError):
        return None


def _match_prediction(items, trip_id, scheduled_at):
    target = _as_datetime(scheduled_at)
    if not target:
        return None
    target_epoch = target.timestamp()
    matches = []
    for item in items:
        if item.get('trip') != trip_id:
            continue
        stamp = _as_datetime(item.get('scheduled_at'))
        if stamp and abs(stamp.timestamp() - target_epoch) <= 120:
            matches.append(item)
    return matches[0] if len(matches) == 1 else None


def _resolve_trip_by_schedule(db, leg, aliases):
    """Fallback for equivalent trips whose source feed changed its trip_id.

    Match route, exact origin/destination stops and close scheduled times. The
    fallback is accepted only when one local trip satisfies all conditions.
    """
    start = _as_datetime(leg.get('startTime'))
    end = _as_datetime(leg.get('endTime'))
    origin = _resolve_stop(db, (leg.get('from') or {}).get('stopId'), aliases)
    destination = _resolve_stop(db, (leg.get('to') or {}).get('stopId'), aliases)
    route = leg.get('route') or {}
    line = leg.get('routeShortName') or route.get('shortName')
    if not (start and end and origin and destination and line):
        return None

    departures = store.departures(db, origin, now=start, past=120, horizon=120, limit=None)
    target_start, target_end = start.timestamp(), end.timestamp()
    candidates = []
    for row in departures.get('items', []):
        if row.get('line', '').strip().casefold() != str(line).strip().casefold():
            continue
        if abs(row['timestamp'] - target_start) > 120:
            continue
        endpoint = db.execute('''SELECT x.sequence, COALESCE(a.arrival,x.departure) AS arrival
            FROM times x LEFT JOIN alighting a ON a.trip=x.trip AND a.sequence=x.sequence
            WHERE x.trip=? AND x.stop=? AND x.sequence>?
              AND COALESCE(a.dropoff,'0')!='1'
              AND COALESCE(a.arrival,x.departure) IS NOT NULL
            ORDER BY x.sequence LIMIT 1''',
            (row['trip'], destination, row['sequence'])).fetchone()
        if not endpoint:
            continue
        tz_row = db.execute('SELECT timezone FROM agencies WHERE id=?', (row['agency'],)).fetchone()
        try:
            service_day = date.fromisoformat(row['service_date'][:4]+'-'+row['service_date'][4:6]+'-'+row['service_date'][6:8])
            service_origin = store.service_origin(service_day, ZoneInfo(tz_row['timezone']))
        except (TypeError, ValueError, KeyError):
            continue
        arrival_epoch = service_origin + endpoint['arrival']
        if abs(arrival_epoch - target_end) <= 300:
            candidates.append(row)
    unique = {(row['trip'], row['service_date'], row['sequence']): row for row in candidates}
    return next(iter(unique.values()))['trip'] if len(unique) == 1 else None


def _decorate_realtime(db, itineraries, predictions, realtime, realtime_sources):
    if not predictions:
        return
    meta = store.metadata(db)
    aliases = predictions.aliases(meta['source_sha256'])
    now = datetime.now(timezone.utc)
    now_epoch = now.timestamp()
    departures = {}
    local_trips = {}

    for itinerary in itineraries:
        for leg in itinerary.get('legs', []):
            if not leg.get('tripId') or leg.get('mode') in ('WALK', 'FOOT'):
                continue
            local_trip = _resolve_trip(db, leg.get('tripId'), aliases)
            if not local_trip:
                local_trip = _resolve_trip_by_schedule(db, leg, aliases)
            leg.setdefault('traverseRealtime', {})['match_status'] = 'matched' if local_trip else 'unmatched'
            if not local_trip:
                continue
            local_trips[id(leg)] = local_trip
            start = _as_datetime(leg.get('startTime'))
            if start and -180 <= start.timestamp() - now_epoch <= 6 * 3600:
                for endpoint, scheduled in (('from', leg.get('startTime')), ('to', leg.get('endTime'))):
                    place = leg.get(endpoint) or {}
                    local_stop = _resolve_stop(db, place.get('stopId'), aliases)
                    if not local_stop:
                        continue
                    if local_stop not in departures:
                        departures[local_stop] = predictions.apply(db, local_stop, now=now)
                    match = _match_prediction(departures[local_stop].get('items', []), local_trip, scheduled)
                    # The destination timestamp is an arrival. Do not present
                    # a downstream stop's departure estimate as an arrival.
                    if endpoint == 'to' and match and match.get('time_kind') != 'arrival' and match.get('kind') not in ('cancelled', 'skipped'):
                        continue
                    if match and match.get('kind') != 'scheduled':
                        leg.setdefault('traverseRealtime', {})[endpoint] = {
                            key: match.get(key) for key in ('kind', 'expected_at', 'delay_seconds', 'time_kind', 'source_id')
                        }

    if not local_trips or not realtime:
        return
    routes = {r['id']: r for r in store.routes(db)}
    try:
        report = realtime.get(routes)
    except Exception:
        return
    sources_by_id = {s['id']: s for s in realtime_sources}
    local_live = {}
    for vehicle in report.get('vehicles', []):
        raw_trip = vehicle.get('trip_id')
        if not raw_trip:
            continue
        source = sources_by_id.get(vehicle.get('id', '').split(':', 1)[0], {})
        candidates = set()
        for candidate in _id_candidates(raw_trip):
            row = db.execute('SELECT id FROM trips WHERE id=?', (candidate,)).fetchone()
            if row:
                candidates.add(row['id'])
            if source.get('trip_prefix'):
                prefixed = source['trip_prefix'] + candidate
                row = db.execute('SELECT id FROM trips WHERE id=?', (prefixed,)).fetchone()
                if row:
                    candidates.add(row['id'])
            mapping = aliases.get(source.get('id', ''), {})
            candidates.update(t for t in mapping.get('trips', {}).get(candidate, [])
                              if db.execute('SELECT 1 FROM trips WHERE id=?', (t,)).fetchone())
        if len(candidates) == 1:
            local_live.setdefault(next(iter(candidates)), []).append(vehicle)

    for itinerary in itineraries:
        for leg in itinerary.get('legs', []):
            local_trip = local_trips.get(id(leg))
            if not local_trip:
                continue
            vehicles = local_live.get(local_trip, [])
            fresh = [v for v in vehicles if isinstance(v.get('timestamp'), (int, float))
                     and -60 <= now_epoch - v['timestamp'] <= 120]
            if len(fresh) == 1:
                v = fresh[0]
                leg.setdefault('traverseRealtime', {})['vehicle'] = {
                    key: v.get(key) for key in ('lat', 'lon', 'bearing', 'speed', 'timestamp', 'line', 'network')
                }


def _annotate_missed_connections(itineraries):
    """Flag only connections whose arrival and next departure are both live."""
    for itinerary in itineraries:
        legs = itinerary.get('legs', [])
        transit_indexes = [i for i, leg in enumerate(legs)
                           if leg.get('tripId') and leg.get('mode') not in ('WALK', 'FOOT')]
        warnings = []
        for left_index, right_index in zip(transit_indexes, transit_indexes[1:]):
            left = legs[left_index].get('traverseRealtime', {})
            right = legs[right_index].get('traverseRealtime', {})
            arrival = left.get('to')
            departure = right.get('from')
            if not (arrival and arrival.get('kind') == 'realtime'
                    and arrival.get('time_kind') == 'arrival'
                    and departure and departure.get('kind') == 'realtime'
                    and departure.get('expected_at')):
                continue
            arrival_at = _as_datetime(arrival.get('expected_at'))
            departure_at = _as_datetime(departure.get('expected_at'))
            if not arrival_at or not departure_at:
                continue
            walk_seconds = sum(max(0, int(legs[i].get('duration') or 0))
                               for i in range(left_index + 1, right_index)
                               if legs[i].get('mode') in ('WALK', 'FOOT'))
            if arrival_at.timestamp() + walk_seconds > departure_at.timestamp():
                warnings.append({'type': 'missed_connection', 'after_leg': left_index,
                                 'before_leg': right_index})
        if warnings:
            itinerary['traverseRealtimeWarnings'] = warnings


def plan(db, query, transport, predictions=None, realtime=None, realtime_sources=()):
    """Plan a multimodal trip through Transitous and annotate exact local matches."""
    points = []
    has_coordinates = all(query.get(k) not in (None, '') for k in ('fromLat', 'fromLon', 'toLat', 'toLon'))
    if has_coordinates:
        for prefix in ('from', 'to'):
            lat, lon = float(query[prefix + 'Lat']), float(query[prefix + 'Lon'])
            if not (math.isfinite(lat) and math.isfinite(lon) and 42 <= lat <= 48 and -3 <= lon <= 4):
                raise ValueError('Les deux points doivent se trouver en Nouvelle-Aquitaine.')
            points.append((lat, lon))
    else:
        for field in ('from', 'to'):
            row = db.execute('SELECT lat,lon FROM stops WHERE id=?', (query.get(field, ''),)).fetchone()
            if not row:
                raise ValueError('Arrêt inconnu dans les données importées.')
            points.append((float(row['lat']), float(row['lon'])))

    when = _as_datetime(query.get('at')) or datetime.now(ZoneInfo('Europe/Paris'))
    params = urlencode({
        'fromPlace': '{:.6f},{:.6f}'.format(*points[0]),
        'toPlace': '{:.6f},{:.6f}'.format(*points[1]),
        'time': when.astimezone(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
        'arriveBy': 'false',
        'detailedLegs': 'true',
        'detailedTransfers': 'true',
        # Preserve individual trip ids on stay-seated/interlined services so
        # local GTFS-RT can be matched against the actual trip.
        'joinInterlinedLegs': 'false',
        'realtimeMode': 'OFF',
    })
    contact = os.environ.get('TRAVERSE_TRANSITOUS_CONTACT', '').strip()
    user_agent = 'Traverse/0.3' + (' (' + contact + ')' if contact else '')
    try:
        raw = transport.get(
            BASE_URL + '/api/v6/plan?' + params,
            ttl=20,
            headers={'Accept': 'application/json', 'User-Agent': user_agent},
            limit=5 * 1024 * 1024,
        )
        payload = json.loads(raw.decode('utf-8'))
    except Exception:
        return {'items': [], 'message': 'Le calculateur Transitous est momentanément indisponible.',
                'provider': 'Transitous', 'sources_url': SOURCES_URL}
    itineraries = payload.get('itineraries') or (payload.get('plan') or {}).get('itineraries') or []
    if not itineraries and payload.get('error'):
        message = payload['error'].get('message') if isinstance(payload['error'], dict) else None
        return {'items': [], 'message': message or 'Aucun itinéraire trouvé par Transitous.',
                'provider': 'Transitous', 'sources_url': SOURCES_URL}
    _decorate_realtime(db, itineraries, predictions, realtime, realtime_sources)
    _annotate_missed_connections(itineraries)
    return {'items': itineraries, 'provider': 'Transitous', 'realtime_mode': 'OFF',
            'sources_url': SOURCES_URL, 'message': 'Aucun itinéraire trouvé.' if not itineraries else None}
