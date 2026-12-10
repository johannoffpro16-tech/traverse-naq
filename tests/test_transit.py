import csv
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import zipfile
from transit.gtfs import import_feed, seconds
from transit import store
from transit.bikes import normalize_stations, discovery_feeds
from transit.server import Application


def archive(path, change=None):
    tables={
        'agency.txt':[['agency_id','agency_name','agency_url','agency_timezone'],['network-one','Réseau Un','https://example.org','Europe/Paris'],['network-two','Réseau Deux','https://example.org','Europe/Paris']],
        'routes.txt':[['route_id','agency_id','route_short_name','route_long_name','route_type'],['one:A','network-one','A','Centre','3'],['two:A','network-two','A','Autre ville','3']],
        'stops.txt':[['stop_id','stop_name','stop_lat','stop_lon','location_type'],['one:stop','Église','44.8','-0.5','0'],['two:stop','Église','46','1','0'],['end','Terminus','44.9','-0.6','0']],
        'trips.txt':[['trip_id','route_id','service_id','trip_headsign'],['night','one:A','monday','Terminus'],['removed','one:A','removed','Terminus'],['added','one:A','added','Terminus'],['no-boarding','one:A','monday','Terminus']],
        'stop_times.txt':[['trip_id','stop_id','stop_sequence','arrival_time','departure_time','pickup_type'],['night','one:stop','1','25:10:00','25:10:00','0'],['night','end','2','25:20:00','25:20:00','0'],['removed','one:stop','1','25:11:00','25:11:00','0'],['removed','end','2','25:20:00','25:20:00','0'],['added','one:stop','1','25:12:00','25:12:00','0'],['added','end','2','25:22:00','25:22:00','0'],['no-boarding','one:stop','1','25:13:00','25:13:00','1'],['no-boarding','end','2','25:23:00','25:23:00','0']],
        'calendar.txt':[['service_id','monday','tuesday','wednesday','thursday','friday','saturday','sunday','start_date','end_date'],['monday','1','0','0','0','0','0','0','20260101','20261231'],['removed','1','0','0','0','0','0','0','20260101','20261231']],
        'calendar_dates.txt':[['service_id','date','exception_type'],['removed','20261207','2'],['added','20261207','1']],
    }
    if change:
        change(tables)
    with zipfile.ZipFile(path,'w') as z:
        for name,rows in tables.items():
            s=io.StringIO();csv.writer(s).writerows(rows);z.writestr(name,s.getvalue())


class GTFSIntegration(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.root=Path(self.tmp.name)
        self.zip=self.root/'feed.zip'
        self.db=self.root/'region.sqlite'
        archive(self.zip)
        import_feed(self.zip,self.db,True)

    def tearDown(self):
        self.tmp.cleanup()

    def test_midnight_and_calendar_exceptions(self):
        with store.connection(self.db) as db:
            result=store.departures(db,'one:stop',datetime.fromisoformat('2026-12-08T01:00:00+01:00'))
        self.assertEqual([x['trip'] for x in result['items']],['night','added'])
        self.assertEqual(result['items'][0]['scheduled_at'],'2026-12-08T01:10:00+01:00')

    def test_terminus_and_no_boarding_not_offered(self):
        with store.connection(self.db) as db:
            result=store.departures(db,'end',datetime.fromisoformat('2026-12-08T01:00:00+01:00'))
        self.assertEqual(result['items'],[])

    def test_identical_line_names_do_not_merge(self):
        with store.connection(self.db) as db:
            routes=store.routes(db,'network-one')
            stops=store.stops(db,query='eglise')
        self.assertEqual([r['id'] for r in routes],['one:A'])
        self.assertEqual(len(stops['items']),2)

    def test_database_survives_failed_import(self):
        before=self.db.read_bytes()
        archive(self.zip,lambda t:t['stops.txt'][1].__setitem__(2,'broken'))
        with self.assertRaises(ValueError):
            import_feed(self.zip,self.db,True)
        self.assertEqual(self.db.read_bytes(),before)

    def test_frequency_templates_are_not_exposed_as_exact_times(self):
        archive(self.zip,lambda t:t.update({'frequencies.txt':[['trip_id','start_time','end_time','headway_secs'],['night','08:00:00','09:00:00','600']]}))
        with self.assertRaisesRegex(ValueError,'fréquence'):
            import_feed(self.zip,self.db,True)

    def test_map_only_has_explicit_schedule_status(self):
        import_feed(self.zip,self.db,False)
        with store.connection(self.db) as db:
            d=store.departures(db,'one:stop')
        self.assertEqual(d['status'],'not_installed')

    def test_unknown_stop(self):
        with store.connection(self.db) as db:
            with self.assertRaises(LookupError):
                store.departures(db,'unknown')

    def test_query_is_bound_not_executed(self):
        with store.connection(self.db) as db:
            self.assertEqual(store.routes(db,"' OR 1=1 --"),[])

    def test_http_errors_and_path_traversal(self):
        app=Application(self.db)
        for path,query,expected in [('/api/stops','bbox=NaN,0,1,1',400),('/api/stops','limit=99999',400),('/api/stop','id=unknown',404),('/api/unknown','',404),('/../config/realtime.json','',404),('/api/departures','id=one%3Astop&at=2026-12-08T01%3A00%3A00',400)]:
            captured=[]
            body=b''.join(app({'PATH_INFO':path,'QUERY_STRING':query,'REQUEST_METHOD':'GET'},lambda status,headers:captured.append(status)))
            self.assertTrue(captured[0].startswith(str(expected)),(path,captured,body))


class TimeRules(unittest.TestCase):
    def test_gtfs_hours_can_exceed_24(self):
        self.assertEqual(seconds('25:10:00'),90600)
        with self.assertRaises(ValueError):seconds('12:99:00')

    def test_dst_origin_uses_elapsed_hours(self):
        from datetime import date
        from zoneinfo import ZoneInfo
        # Au passage à l'heure d'été, midi Paris = 10:00 UTC ; origine = 22:00 UTC la veille.
        stamp=store.service_origin(date(2026,3,29),ZoneInfo('Europe/Paris'))
        self.assertEqual(datetime.fromtimestamp(stamp,timezone.utc).isoformat(),'2026-03-28T22:00:00+00:00')


class BikeRules(unittest.TestCase):
    def test_unknown_is_not_zero_and_stale_is_hidden(self):
        info={'data':{'stations':[{'station_id':'x','name':'Test','lat':45,'lon':0},{'station_id':'y','name':'Absent','lat':45,'lon':0}]}}
        status={'last_updated':1000,'data':{'stations':[{'station_id':'x','last_reported':1000,'num_bikes_available':0,'num_docks_available':3,'is_installed':True,'is_renting':True,'is_returning':True}]}}
        result=normalize_stations(info,status,{'id':'one','name':'Test'},now=1001)
        self.assertEqual(result['stations'][0]['bikes'],0)
        self.assertIsNone(result['stations'][1]['bikes'])
        stale=normalize_stations(info,status,{'id':'one','name':'Test'},now=2000)
        self.assertIsNone(stale['stations'][0]['bikes'])

    def test_gbfs_discovery_versions(self):
        feed=[{'name':'station_information','url':'https://example.org/info'}]
        for data in [{'feeds':feed},{'fr':{'feeds':feed}}]:
            self.assertIn('station_information',discovery_feeds({'data':data}))


try:
    from google.transit import gtfs_realtime_pb2 as pb
except ImportError:
    pb=None


@unittest.skipIf(pb is None,'Installer gtfs-realtime-bindings pour les tests temps réel')
class RealtimeRules(unittest.TestCase):
    def feed(self):
        f=pb.FeedMessage();f.header.gtfs_realtime_version='2.0';f.header.timestamp=1000
        e=f.entity.add();e.id='test';v=e.vehicle;v.trip.route_id='A';v.position.latitude=0;v.position.longitude=0;v.timestamp=1000
        return f

    def test_zero_coordinates_and_exact_route_binding(self):
        from transit.realtime import decode_vehicles
        source={'id':'one','network_id':'one','route_prefix':'one:'}
        routes={'one:A':{'name':'A','color':'FF0000','mode':3,'agency':'one'}}
        result=decode_vehicles(self.feed().SerializeToString(),source,routes,1001)
        self.assertEqual(result['vehicles'][0]['route'],'one:A')
        self.assertEqual(result['vehicles'][0]['lat'],0)
        routes['one:A']['agency']='two'
        result=decode_vehicles(self.feed().SerializeToString(),source,routes,1001)
        self.assertIsNone(result['vehicles'][0]['route'])

    def test_old_vehicles_not_displayed(self):
        from transit.realtime import decode_vehicles
        result=decode_vehicles(self.feed().SerializeToString(),{'id':'one','network_id':'one'}, {},2000)
        self.assertEqual(result['status'],'stale')
        self.assertEqual(result['vehicles'],[])

    def test_differential_feed_rejected(self):
        from transit.realtime import decode_vehicles
        f=self.feed();f.header.incrementality=1
        with self.assertRaises(ValueError):decode_vehicles(f.SerializeToString(),{'id':'one','network_id':'one'}, {},1001)

    def test_alerts_respect_active_period(self):
        from transit.realtime import decode_alerts
        f=pb.FeedMessage();f.header.gtfs_realtime_version='2.0';f.header.timestamp=1000
        e=f.entity.add();e.id='alert';a=e.alert;a.header_text.translation.add(text='Travaux',language='fr');a.active_period.add(start=1100,end=1200)
        self.assertEqual(decode_alerts(f.SerializeToString(),{'id':'one','network_id':'one'}, {},1001)['items'],[])
        self.assertEqual(len(decode_alerts(f.SerializeToString(),{'id':'one','network_id':'one'}, {},1150)['items']),1)


if __name__=='__main__':
    unittest.main()
