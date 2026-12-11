#!/usr/bin/env python3
"""Build a read-only GTFS snapshot for Workers Static Assets from region.sqlite."""
import argparse
from collections import defaultdict
from datetime import datetime, timedelta
from hashlib import sha256
import json
import math
from pathlib import Path
import struct
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from transit import store


def bucket(value, bits=12):
    result = 2166136261
    for byte in value.encode("utf-8"):
        result = ((result ^ byte) * 16777619) & 0xFFFFFFFF
    return format(result & ((1 << bits) - 1), "04x" if bits == 12 else "x")


def name_hash(value):
    return sha256(value.encode("utf-8")).hexdigest()


class Snapshot:
    def __init__(self, path):
        self.path = path
        self.files = self.total = self.largest = 0

    def write(self, name, data):
        body = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
        self.write_bytes(name + ".json", body)

    def write_bytes(self, filename, body):
        size = len(body)
        if size > 25 * 1024**2:
            raise ValueError(f"{filename} dépasse la limite de 25 Mio")
        self.files += 1
        if self.files > 20000:
            raise ValueError("Le nombre de fichiers dépasse le quota Free")
        dest = self.path / "gtfs" / filename
        dest.parent.mkdir(parents=True, exist_ok=True)
        with dest.open("xb") as file:
            file.write(body)
        self.total += size
        self.largest = max(self.largest, size)


def networks(db):
    def config(filename):
        return json.loads((ROOT / "config" / filename).read_text(encoding="utf-8"))

    realtime = config("realtime.json")
    siri = {n for group in config("siri.json")["networks"].values() for n in group}
    bikes = {s["network_id"] for s in config("bikes.json")}
    positions = {s["network_id"] for s in realtime if s.get("vehicles_url")}
    alerts = {s["network_id"] for s in realtime if s.get("alerts_url")}
    estimates = {n for s in realtime if s.get("trip_updates_url")
                 for n in s.get("network_ids", [s["network_id"]])}
    items = store.networks(db)
    for row in items:
        network = row["id"]
        row.update(positions_configured=network in positions, positions_siri=network in siri,
                   predictions_configured=network in estimates or network in siri,
                   alerts_configured=network in alerts or network in siri, bikes_configured=network in bikes)
        row["modes"] = sorted(int(mode) for mode in (row["modes"] or "").split(",") if mode)
    return items


def stop_indexes(out, stops):
    # All three files share the stable name/id order. A regional search reads
    # only names or coordinates, then decodes rows on the matching pages.
    out.write("stop-names", [stop["search"] for stop in stops])
    coordinates = b"".join(struct.pack("<dd", stop["lat"], stop["lon"]) for stop in stops)
    out.write_bytes("stop-coordinates.bin", coordinates)
    write_stop_pages(out, stops)
    write_stop_packs(out, stops)


def write_stop_packs(out, stops):
    # A packed page supports slicing the selected JSON row bytes, so each
    # Worker can return an exact subset without parsing all stops on the page.
    for start in range(0, len(stops), 4000):
        rows = [json.dumps(stop, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
                for stop in stops[start:start + 4000]]
        offsets = [4 * (len(rows) + 2)]
        for row in rows:
            offsets.append(offsets[-1] + len(row))
        header = struct.pack(f"<{len(rows) + 2}I", len(rows), *offsets)
        out.write_bytes(f"stop-pack/{start // 4000}.bin", header + b"".join(rows))


def write_stop_pages(out, stops):
    for start in range(0, len(stops), 1000):
        lines = (json.dumps(stop, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
                 for stop in stops[start:start + 1000])
        out.write_bytes(f"stop-page/{start // 1000}.txt", "\n".join(lines).encode("utf-8"))


def catalog(db, out, stops, routes):
    agencies = networks(db)
    out.write("networks", agencies)
    out.write("routes", list(routes.values()))
    out.write("stops", list(stops.values()))
    out.write("first-stops", list(stops.values())[:1501])
    stop_indexes(out, list(stops.values()))
    for route in routes:
        out.write("route/" + name_hash(route), store.route_detail(db, route))

    stop_routes = defaultdict(list)
    for sid, rid in db.execute("SELECT sr.stop,r.id FROM stop_routes sr JOIN routes r ON r.id=sr.route ORDER BY r.name,r.id"):
        stop_routes[sid].append(rid)
    agency_names = {a["id"]: a["name"] for a in agencies}
    index, tiles, by_network = defaultdict(dict), defaultdict(list), defaultdict(list)
    for sid, stop in stops.items():
        local_routes = [dict(routes[rid], network_name=agency_names[routes[rid]["agency"]]) for rid in stop_routes[sid]]
        index[bucket(sid)][sid] = {"stop": stop, "routes": local_routes}
        tile = math.floor(stop["lat"] * 10), math.floor(stop["lon"] * 10)
        tiles[tile].append(stop)
        for network in {r["agency"] for r in local_routes}:
            by_network[network].append(stop)
    for key, items in index.items():
        out.write("stop/" + key, items)
    for agency in agencies:
        out.write("stops-network/" + name_hash(agency["id"]), by_network[agency["id"]])
    for (lat, lon), items in tiles.items():
        out.write(f"stop-tile/{lat}_{lon}", items)
    out.write("stop-tiles", {f"{lat},{lon}": True for lat, lon in tiles})


def calendars(db, out):
    ids = {row[0]: i for i, row in enumerate(db.execute(
        "SELECT service FROM trips UNION SELECT service FROM calendar UNION SELECT service FROM exceptions ORDER BY service"
    ))}
    intervals = [(ids[row[0]], *row[1:]) for row in db.execute("SELECT service,start,end,days FROM calendar")]
    exceptions = defaultdict(list)
    for service, day, value in db.execute("SELECT service,date,type FROM exceptions"):
        exceptions[day].append((ids[service], value))
    bounds = [day for _, start, end, _ in intervals for day in (start, end)] + list(exceptions)
    if not bounds:
        raise ValueError("Calendrier GTFS vide")
    minimum, maximum = min(bounds), max(bounds)
    day = datetime.strptime(minimum, "%Y%m%d").date()
    end = datetime.strptime(maximum, "%Y%m%d").date()
    while day <= end:
        stamp = day.strftime("%Y%m%d")
        active = {i for i, start, finish, days in intervals if start <= stamp <= finish and days[day.weekday()] == "1"}
        for service, value in exceptions[stamp]:
            if value == 1:
                active.add(service)
            elif value == 2:
                active.discard(service)
        out.write("days/" + stamp, sorted(active))
        day += timedelta(days=1)
    return ids, minimum, maximum


def schedules(db, out, stops, services):
    trip_rows, groups = {}, defaultdict(dict)
    for row in db.execute("SELECT id,route,service,headsign,last_sequence,last_stop FROM trips"):
        trip_id, route, service, headsign, last_sequence, last_stop = row
        record = {"route": route, "service": services[service], "headsign": headsign,
                  "last_sequence": last_sequence, "last_stop": last_stop}
        groups[bucket(trip_id)][trip_id] = record
        trip_rows[trip_id] = record
    for key, contents in groups.items():
        out.write("trip/" + key, contents)
    del groups
    stop_groups = defaultdict(list)
    for sid in stops:
        stop_groups[bucket(sid)].append(sid)
    n = 0
    sql = """SELECT x.trip,x.sequence,x.departure,x.pickup,x.headsign,
                    COALESCE(a.arrival,x.departure),COALESCE(a.dropoff,'0')
             FROM times x LEFT JOIN alighting a ON a.trip=x.trip AND a.sequence=x.sequence
             WHERE x.stop=? ORDER BY x.departure,x.trip,x.sequence"""
    for key, stop_ids in sorted(stop_groups.items()):
        group = {}
        for sid in stop_ids:
            entries = []
            for trip, seq, seconds, pickup, headsign, arrival, dropoff in db.execute(sql, (sid,)):
                info = trip_rows[trip]
                dest = headsign or info["headsign"] or stops.get(info["last_stop"], {}).get("name") or "Destination non renseignée"
                entries.append([trip, info["service"], info["route"], seq, seconds, dest,
                                pickup, arrival, dropoff, seq >= info["last_sequence"]])
            group[sid] = entries
            n += len(entries)
        out.write("schedule/" + key, group)
    expected = db.execute("SELECT count(*) FROM times").fetchone()[0]
    if expected != n:
        raise ValueError(f"{n} horaires exportés sur {expected}")
    return len(trip_rows), n


def export_aliases(path, fingerprint, out):
    if not path.is_file():
        return []
    aliases = json.loads(path.read_text(encoding="utf-8"))
    if aliases["database_sha256"] != fingerprint:
        raise ValueError("Le fichier aliases.json ne correspond pas à cet instantané GTFS")
    for source, mapping in aliases["sources"].items():
        if not source or not all(c.isascii() and (c.isalnum() or c in "_-") for c in source):
            raise ValueError("Identifiant de source invalide")
        groups = {f"{k:x}": {"trips": {}, "journeys": {}} for k in range(16)}
        reverse = {f"{k:x}": defaultdict(list) for k in range(16)}
        for kind in ("trips", "journeys"):
            for raw, value in mapping.get(kind, {}).items():
                groups[bucket(raw, 4)][kind][raw] = value
                if kind == "trips":
                    for local in value:
                        reverse[bucket(local, 4)][local].append(raw)
        out.write(f"alias/{source}/refs", {k: mapping[k] for k in ("native_sha256", "stops", "routes")})
        for key in groups:
            out.write(f"alias/{source}/{key}", groups[key])
            out.write(f"alias/{source}/reverse/{key}", reverse[key])
    return sorted(aliases["sources"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, default=ROOT / "data/region.sqlite")
    parser.add_argument("--aliases", type=Path, default=ROOT / "data/aliases.json")
    parser.add_argument("--output", type=Path, default=ROOT / "data/cloudflare-assets")
    args = parser.parse_args()
    output = args.output.resolve()
    if output.exists():
        parser.error(f"{output} existe déjà. Indiquer un nouveau répertoire --output pour créer un autre instantané.")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="traverse-assets-", dir=output.parent) as tmp:
        stage = Path(tmp) / "snapshot"
        out = Snapshot(stage)
        with store.connection(args.database) as db:
            db.execute("BEGIN")
            meta = store.metadata(db)
            out.write("metadata", meta)
            routes = {r["id"]: r for r in store.routes(db)}
            stops = {r["id"]: dict(r) for r in db.execute("SELECT * FROM stops ORDER BY name,id")}
            print("Export du catalogue régional…", flush=True)
            catalog(db, out, stops, routes)
            services, minimum, maximum = calendars(db, out)
            print("Export des horaires par arrêt…", flush=True)
            trips, times = schedules(db, out, stops, services)
            alias_sources = export_aliases(args.aliases, meta["source_sha256"], out)
        manifest = {"schema": 1, "source_sha256": meta["source_sha256"], "min_day": minimum, "max_day": maximum,
                    "counts": {"routes": len(routes), "stops": len(stops), "trips": trips, "times": times},
                    "alias_sources": alias_sources}
        out.write("manifest", manifest)
        stage.rename(output)
        print(f"{out.files} fichiers, {out.total:,} octets. Plus grand fichier : {out.largest:,} octets.")
        print(json.dumps(manifest, ensure_ascii=False))


if __name__ == "__main__":
    main()
