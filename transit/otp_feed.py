"""Reduce the regional GTFS bundle to Gironde agencies for the OTP graph."""
import argparse
import csv
import math
import os
import tempfile
import zipfile
from pathlib import Path
from typing import Callable, Dict, Iterable, Set


# Gironde departmental coaches and urban/interurban authorities. Rail stays in
# its own SNCF feed so that Gironde stations can connect to the wider rail net.
INCLUDED_NETWORKS = {
    'GIRONDE', 'CC_SUD_GIRONDE', 'MONTESQUIEU', 'CA_DU_LIBOURNAIS',
    'JALLE_EAU_BOURDE', 'BORDEAUX_METROPOLE', 'COBAS', 'BAC_GIRONDE',
    'NAVETTE_MARITIME_BASSIN_ARCACHON', 'COBAN',
}


def rows(source: zipfile.ZipFile, name: str):
    with source.open(name) as raw:
        text = __import__('io').TextIOWrapper(raw, encoding='utf-8-sig', newline='')
        reader = csv.DictReader(text)
        fields = reader.fieldnames or []
        for row in reader:
            yield fields, row


def collect(source: zipfile.ZipFile, name: str):
    fields = None
    result = []
    for fields, row in rows(source, name):
        result.append(row)
    return fields or [], result


def write_rows(destination: zipfile.ZipFile, name: str, fields, records: Iterable[Dict[str, str]]) -> int:
    count = 0
    with destination.open(name, 'w') as raw:
        text = __import__('io').TextIOWrapper(raw, encoding='utf-8', newline='')
        writer = csv.DictWriter(text, fieldnames=fields, extrasaction='ignore', lineterminator='\n')
        writer.writeheader()
        for record in records:
            writer.writerow(record)
            count += 1
        text.flush()
    return count


def filter_rows(source: zipfile.ZipFile, destination: zipfile.ZipFile, name: str,
                keep: Callable[[Dict[str, str]], bool], on_keep=None) -> int:
    fields = None

    def selected():
        nonlocal fields
        for current_fields, row in rows(source, name):
            fields = current_fields
            if keep(row):
                if on_keep:
                    on_keep(row)
                yield row

    # DictWriter needs the header before the first row. GTFS fields are
    # available from the source archive independently of its first data row.
    with source.open(name) as raw:
        reader = csv.reader(__import__('io').TextIOWrapper(raw, encoding='utf-8-sig', newline=''))
        fields = next(reader)
    return write_rows(destination, name, fields, selected())


def simplify_shape(rows_to_simplify, tolerance_m=20.0):
    """Keep the line geometry while dropping redundant points within 20 m."""
    if len(rows_to_simplify) <= 2:
        return rows_to_simplify
    try:
        latitudes = [float(row['shape_pt_lat']) for row in rows_to_simplify]
        longitudes = [float(row['shape_pt_lon']) for row in rows_to_simplify]
    except (KeyError, ValueError):
        return rows_to_simplify

    latitude_scale = 111320.0
    longitude_scale = latitude_scale * math.cos(math.radians(sum(latitudes) / len(latitudes)))
    points = [(longitudes[i] * longitude_scale, latitudes[i] * latitude_scale)
              for i in range(len(rows_to_simplify))]

    # A short radial pass makes Douglas-Peucker fast even on very dense shapes.
    candidates = [0]
    radial_limit_sq = (tolerance_m / 2.0) ** 2
    for i in range(1, len(points) - 1):
        x0, y0 = points[candidates[-1]]
        x1, y1 = points[i]
        if (x1 - x0) ** 2 + (y1 - y0) ** 2 >= radial_limit_sq:
            candidates.append(i)
    candidates.append(len(points) - 1)

    keep = {candidates[0], candidates[-1]}
    stack = [(0, len(candidates) - 1)]
    tolerance_sq = tolerance_m ** 2
    while stack:
        start, end = stack.pop()
        ax, ay = points[candidates[start]]
        bx, by = points[candidates[end]]
        dx, dy = bx - ax, by - ay
        length_sq = dx * dx + dy * dy
        max_distance_sq, farthest = 0.0, None
        for pos in range(start + 1, end):
            index = candidates[pos]
            px, py = points[index]
            if length_sq:
                fraction = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length_sq))
                nearest_x, nearest_y = ax + fraction * dx, ay + fraction * dy
            else:
                nearest_x, nearest_y = ax, ay
            distance_sq = (px - nearest_x) ** 2 + (py - nearest_y) ** 2
            if distance_sq > max_distance_sq:
                max_distance_sq, farthest = distance_sq, pos
        if farthest is not None and max_distance_sq > tolerance_sq:
            keep.add(candidates[farthest])
            stack.append((start, farthest))
            stack.append((farthest, end))
    return [rows_to_simplify[i] for i in sorted(keep)]


def filter_shapes(source: zipfile.ZipFile, destination: zipfile.ZipFile, shape_ids: Set[str]) -> int:
    fields = None
    with source.open('shapes.txt') as raw:
        reader = csv.DictReader(__import__('io').TextIOWrapper(raw, encoding='utf-8-sig', newline=''))
        fields = reader.fieldnames or []

    def selected_rows():
        active_id = None
        active_rows = []
        completed = set()

        def finish_shape():
            if active_id in shape_ids:
                yield from simplify_shape(active_rows)

        with source.open('shapes.txt') as raw:
            reader = csv.DictReader(__import__('io').TextIOWrapper(raw, encoding='utf-8-sig', newline=''))
            for row in reader:
                shape_id = row.get('shape_id', '')
                if shape_id != active_id:
                    yield from finish_shape()
                    if shape_id in completed:
                        raise ValueError('shapes.txt is not grouped by shape_id; refusing to create incomplete line geometries.')
                    if active_id is not None:
                        completed.add(active_id)
                    active_id, active_rows = shape_id, []
                if shape_id in shape_ids:
                    active_rows.append(row)
            yield from finish_shape()

    return write_rows(destination, 'shapes.txt', fields, selected_rows())


def prepare(source_path: Path, destination_path: Path) -> None:
    destination_path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(prefix=destination_path.name + '.', suffix='.part', dir=str(destination_path.parent))
    os.close(fd)
    temporary_path = Path(temporary_name)

    try:
        with zipfile.ZipFile(source_path) as source, zipfile.ZipFile(
            temporary_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=1
        ) as destination:
            agency_fields, agencies = collect(source, 'agency.txt')
            agency_ids = {
                row['agency_id'] for row in agencies
                if row.get('agency_id', '').split(':Operator:', 1)[0] in INCLUDED_NETWORKS
            }
            route_fields, routes = collect(source, 'routes.txt')
            selected_routes = [row for row in routes if row.get('agency_id') in agency_ids]
            selected_route_ids = {row['route_id'] for row in selected_routes}
            used_agency_ids = {row['agency_id'] for row in selected_routes if row.get('agency_id')}
            write_rows(destination, 'agency.txt', agency_fields,
                       (row for row in agencies if row.get('agency_id') in used_agency_ids))
            write_rows(destination, 'routes.txt', route_fields, selected_routes)

            trip_ids: Set[str] = set()
            service_ids: Set[str] = set()
            shape_ids: Set[str] = set()

            def keep_trip(row):
                if row.get('route_id') not in selected_route_ids:
                    return False
                trip_ids.add(row['trip_id'])
                if row.get('service_id'):
                    service_ids.add(row['service_id'])
                if row.get('shape_id'):
                    shape_ids.add(row['shape_id'])
                return True

            trips_count = filter_rows(source, destination, 'trips.txt', keep_trip)
            stop_ids: Set[str] = set()

            def keep_stop_time(row):
                if row.get('trip_id') not in trip_ids:
                    return False
                if row.get('stop_id'):
                    stop_ids.add(row['stop_id'])
                return True

            stop_times_count = filter_rows(source, destination, 'stop_times.txt', keep_stop_time)
            stops_fields, all_stops = collect(source, 'stops.txt')
            stops_by_id = {row['stop_id']: row for row in all_stops if row.get('stop_id')}
            pending = list(stop_ids)
            while pending:
                parent = stops_by_id.get(pending.pop(), {}).get('parent_station', '')
                if parent and parent not in stop_ids:
                    stop_ids.add(parent)
                    pending.append(parent)
            stops_count = write_rows(
                destination, 'stops.txt', stops_fields,
                (row for row in all_stops if row.get('stop_id') in stop_ids),
            )
            shapes_count = filter_shapes(source, destination, shape_ids)
            calendar_count = filter_rows(
                source, destination, 'calendar.txt', lambda row: row.get('service_id') in service_ids
            )
            calendar_dates_count = filter_rows(
                source, destination, 'calendar_dates.txt', lambda row: row.get('service_id') in service_ids
            )
            transfers_count = filter_rows(
                source, destination, 'transfers.txt',
                lambda row: row.get('from_stop_id') in stop_ids and row.get('to_stop_id') in stop_ids,
            )

        temporary_path.replace(destination_path)
        print('GTFS OTP préparé : {}'.format(destination_path))
        print('Réseaux retenus : {} ; lignes : {} ; courses : {} ; arrêts : {} ; horaires : {} ; tracés : {}'.format(
            len(used_agency_ids), len(selected_route_ids), trips_count, stops_count,
            stop_times_count, shapes_count,
        ))
        print('Calendriers : {} ; exceptions : {} ; correspondances : {}'.format(
            calendar_count, calendar_dates_count, transfers_count,
        ))
    except Exception:
        temporary_path.unlink(missing_ok=True)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    prepare(args.source, args.destination)


if __name__ == '__main__':
    main()
