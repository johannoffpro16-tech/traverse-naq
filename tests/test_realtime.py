from datetime import datetime,timezone
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
from transit import store
from transit.gtfs import import_feed
from transit.predictions import forecast,Predictions
from transit.siri import decode_calls,decode_vehicles,delivery,documents,stamp,Siri
from transit.transport import Transport,FetchError
from test_transit import archive
try:
    from google.transit import gtfs_realtime_pb2 as pb
except ImportError:
    pb=None


@unittest.skipIf(pb is None,'GTFS-RT non installé')
class ForecastRules(unittest.TestCase):
    def setUp(self):
        self.row={'trip':'night','service_date':'20261207','sequence':4,'route':'one:A','line':'A','color':'11695F','stop_id':'one:stop','timestamp':10000,'scheduled_at':datetime.fromtimestamp(10000,timezone.utc).isoformat(),'kind':'scheduled'}
        self.map={'stops':{'raw':'one:stop'}}
        self.u=pb.TripUpdate();self.u.trip.trip_id='raw-night';self.u.trip.start_date='20261207'

    def test_explicit_prediction_and_uncertainty(self):
        call=self.u.stop_time_update.add(stop_sequence=4,stop_id='raw')
        call.departure.time=10300;call.departure.delay=300;call.departure.uncertainty=120
        r=forecast(self.u,self.row,self.map,9900)
        self.assertEqual((r['kind'],r['timestamp'],r['delay_seconds'],r['uncertainty']),('realtime',10300,300,120))

    def test_zero_delay_is_realtime(self):
        call=self.u.stop_time_update.add(stop_sequence=4,stop_id='raw');call.departure.delay=0
        self.assertEqual(forecast(self.u,self.row,self.map,9900)['kind'],'realtime')

    def test_delay_propagation_is_stopped_by_no_data(self):
        call=self.u.stop_time_update.add(stop_sequence=1);call.departure.delay=90
        self.assertEqual(forecast(self.u,self.row,self.map,9900)['timestamp'],10090)
        self.u.stop_time_update.add(stop_sequence=3,schedule_relationship=2)
        self.assertIsNone(forecast(self.u,self.row,self.map,9900))

    def test_skipped_stop_and_cancelled_trip(self):
        self.u.stop_time_update.add(stop_sequence=4,stop_id='raw',schedule_relationship=1)
        self.assertEqual(forecast(self.u,self.row,self.map,9900)['kind'],'skipped')
        self.u.trip.schedule_relationship=3
        self.assertEqual(forecast(self.u,self.row,self.map,9900)['kind'],'cancelled')

    def test_wrong_stop_is_never_updated(self):
        call=self.u.stop_time_update.add(stop_sequence=4,stop_id='wrong');call.departure.delay=60
        self.assertIsNone(forecast(self.u,self.row,self.map,9900))

    def test_stop_without_sequence_is_not_bound_to_a_loop(self):
        call=self.u.stop_time_update.add(stop_id='raw');call.departure.delay=60
        self.assertIsNone(forecast(self.u,self.row,self.map,9900))


class HTTPRules(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name)/'cache.sqlite'

    def tearDown(self):self.tmp.cleanup()

    def response(self):
        response=io.BytesIO(b'payload');response.headers={};return response

    def test_cache_is_shared_between_workers(self):
        a,b=Transport(self.path),Transport(self.path)
        with patch('urllib.request.urlopen',side_effect=lambda *a,**k:self.response()) as request:
            self.assertEqual(a.get('https://example.org/a',now=1000),b'payload')
            self.assertEqual(b.get('https://example.org/a',now=1001),b'payload')
            self.assertEqual(request.call_count,1)

    def test_quota_is_shared_across_methods_and_workers(self):
        a,b=Transport(self.path),Transport(self.path)
        with patch('urllib.request.urlopen',side_effect=lambda *a,**k:self.response()) as request:
            a.get('https://example.org/et',bucket='nam',interval=31,now=1000)
            with self.assertRaises(FetchError) as caught:b.get('https://example.org/vm',bucket='nam',interval=31,now=1001)
            self.assertEqual(caught.exception.status,'rate_limited')
            self.assertEqual(request.call_count,1)

    def test_retry_after_is_respected(self):
        a=Transport(self.path)
        error=urllib.error.HTTPError('https://example.org',429,'Limit',{'Retry-After':'60'},None)
        with patch('urllib.request.urlopen',side_effect=error) as request:
            with self.assertRaises(FetchError):a.get('https://example.org',bucket='nam',now=1000)
            with self.assertRaises(FetchError):a.get('https://example.org',bucket='nam',now=1030)
            self.assertEqual(request.call_count,1)

    def test_post_cache_identity_ignores_changing_timestamp(self):
        a=Transport(self.path)
        with patch('urllib.request.urlopen',side_effect=lambda *a,**k:self.response()) as request:
            a.get('https://example.org',method='POST',body=b'time1',identity='et',now=1000)
            a.get('https://example.org',method='POST',body=b'time2',identity='et',now=1001)
            self.assertEqual(request.call_count,1)


class SiriRules(unittest.TestCase):
    def setUp(self):
        self.now=stamp('2026-12-09T21:00:00+01:00')
        self.routes={'N:Line:1':{'id':'N:Line:1','agency':'N:Operator:1','name':'1','color':'11695F','description':'Centre','mode':3}}

    def et(self,monitored='true'):
        return ('<Siri xmlns="http://www.siri.org.uk/siri"><ServiceDelivery><EstimatedTimetableDelivery><ResponseTimestamp>2026-12-09T21:00:00.123456789+01:00</ResponseTimestamp><EstimatedJourneyVersionFrame><EstimatedVehicleJourney><LineRef>N:Line:1:LOC</LineRef><DatedVehicleJourneyRef>N:ServiceJourney:trip:LOC</DatedVehicleJourneyRef><Monitored>'+monitored+'</Monitored><DestinationName>Gare</DestinationName><EstimatedCalls><EstimatedCall><StopPointRef>MOBIITI:Quay:1</StopPointRef><Order>1</Order><AimedDepartureTime>2026-12-09T21:05:00+01:00</AimedDepartureTime><ExpectedDepartureTime>2026-12-09T21:07:00+01:00</ExpectedDepartureTime></EstimatedCall></EstimatedCalls></EstimatedVehicleJourney></EstimatedJourneyVersionFrame></EstimatedTimetableDelivery></ServiceDelivery></Siri>').encode()

    def test_nanoseconds_supported_on_python39(self):
        self.assertAlmostEqual(stamp('2026-12-09T21:00:00.123456789+01:00'),self.now+.123456,places=5)

    def test_concatenated_documents_are_processed(self):
        data=b'<?xml version="1.0"?>'+self.et()+self.et()
        result=decode_calls(data,'EstimatedTimetable',self.routes,self.now)
        self.assertEqual(len(result),2)
        self.assertEqual(result[0]['trip'],'N:VehicleJourney:trip')
        self.assertEqual(result[0]['route'],'N:Line:1')

    def test_unmonitored_is_not_a_prediction(self):
        self.assertEqual(decode_calls(self.et('false'),'EstimatedTimetable',self.routes,self.now),[])

    def test_old_delivery_is_rejected(self):
        with self.assertRaises(FetchError):decode_calls(self.et(),'EstimatedTimetable',self.routes,self.now+1000)

    def test_http200_echo_is_not_success(self):
        with self.assertRaises(FetchError):delivery(b'<Siri><ServiceRequest/></Siri>','EstimatedTimetable',self.now)

    def test_entities_are_rejected(self):
        with self.assertRaises(FetchError):documents(b'<!DOCTYPE x [<!ENTITY x "bad">]><x>&x;</x>')

    def test_provider_error_is_not_an_empty_network(self):
        data=b'<Siri xmlns="http://www.siri.org.uk/siri"><VehicleMonitoringDelivery><ErrorCondition><CapabilityNotSupportedError/></ErrorCondition></VehicleMonitoringDelivery></Siri>'
        with self.assertRaises(FetchError) as caught:decode_vehicles(data,self.routes,self.now)
        self.assertEqual(caught.exception.status,'provider_error')


@unittest.skipIf(pb is None,'GTFS-RT non installé')
class PredictionIntegration(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
        archive(self.root/'feed.zip');import_feed(self.root/'feed.zip',self.root/'data.sqlite',True)
        with store.connection(self.root/'data.sqlite') as db:fingerprint=store.metadata(db)['source_sha256']
        aliases={'database_sha256':fingerprint,'sources':{'test':{'trips':{'raw-night':['night']},'stops':{'raw-stop':'one:stop'},'routes':{'A':'one:A'},'journeys':{'raw-night':{'route':'one:A','destination':'Terminus'}}}}}
        (self.root/'aliases.json').write_text(json.dumps(aliases))
        self.now=datetime.fromisoformat('2026-12-08T01:00:00+01:00')
        self.source={'id':'test','name':'Test','network_id':'network-one','source_page':'https://example.org','trip_updates_url':'https://example.org/rt','trip_prefix':'one:'}

    def tearDown(self):self.tmp.cleanup()

    def feed(self):
        f=pb.FeedMessage();f.header.gtfs_realtime_version='2.0';f.header.timestamp=int(self.now.timestamp())
        u=f.entity.add(id='u').trip_update;u.trip.trip_id='raw-night';u.trip.route_id='A';u.trip.start_date='20261207';u.timestamp=f.header.timestamp
        call=u.stop_time_update.add(stop_sequence=1,stop_id='raw-stop');call.departure.time=int(datetime.fromisoformat('2026-12-08T01:15:00+01:00').timestamp());call.departure.delay=300
        return f

    def apply(self,data):
        class Fake:
            def get(self,*a,**k):return data
        predictions=Predictions([self.source],self.root/'aliases.json',Fake())
        with store.connection(self.root/'data.sqlite') as db:return predictions.apply(db,'one:stop',now=self.now)

    def test_predictions_are_merged_into_the_correct_scheduled_departure(self):
        result=self.apply(self.feed().SerializeToString())
        self.assertEqual(result['realtime_count'],1)
        self.assertEqual(len(result['items']),2)
        target=next(r for r in result['items'] if r['trip']=='night')
        self.assertEqual(target['kind'],'realtime')
        self.assertEqual(target['delay_seconds'],300)

    def test_stale_feed_falls_back_to_labelled_schedule(self):
        f=self.feed();f.header.timestamp-=1000
        result=self.apply(f.SerializeToString())
        self.assertEqual(result['realtime_count'],0)
        self.assertEqual(result['prediction_sources'][0]['status'],'stale')
        self.assertTrue(all(r['kind']=='scheduled' for r in result['items']))

    def test_differential_feed_cannot_be_treated_as_snapshot(self):
        f=self.feed();f.header.incrementality=1
        result=self.apply(f.SerializeToString())
        self.assertEqual(result['realtime_count'],0)
        self.assertEqual(result['prediction_sources'][0]['status'],'unsupported')

    def test_mappings_from_another_gtfs_version_are_not_used(self):
        data=json.loads((self.root/'aliases.json').read_text());data['database_sha256']='other';(self.root/'aliases.json').write_text(json.dumps(data))
        result=self.apply(self.feed().SerializeToString())
        self.assertEqual(result['prediction_sources'][0]['status'],'mapping_missing')
