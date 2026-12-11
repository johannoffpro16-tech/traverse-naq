// Fixed public feeds, shared by the map and its timetable worker.
const regionalOffers = {
  agen: ['live:agen', 'Tempo Bus · Agen'],
  sarlat: ['live:sarlat', 'Sarlat Bus'],
  filbus: ['live:filbus', 'Fil Bus · Saint-Maixent-l’École'],
  respire: ['live:respire', 'RespiRé · Île de Ré'],
  navette30: ['live:navette30', '30’Direct · Bordeaux Aéroport'],
  rrtl: ['live:rrtl', 'RRTL · réseaux et cars des Landes']
};
const landesAgencies = {
  10: 'CA_GRAND_DAX:Operator:1', 13: 'MACS:Operator:9',
  14: 'LANDES:Operator:8', 16: 'BISCARROSSE:Operator:1'
};
const hubupMaps = {
  'Cars régionaux de Charente-Maritime': 1883561, 'Cars de la Creuse': 6766388,
  'Fouras – Aix': 58569995, 'Navette aéroport de Limoges': 2701960,
  'Limoges périurbain': 56988459, 'Côte Landes Nature': 5672871,
  'Escape Tè': 7443869, 'Couralin': 4340829, 'Biscabus': 2176475,
  'Yégo': 6285631, 'Cars des Landes': 8339633
};
const hubupByNetwork = {
  CHARENTE_MARITIME:['Cars régionaux de Charente-Maritime','Fouras – Aix'],
  CREUSE:['Cars de la Creuse'], CA_LIMOGES_METROPOLE:['Limoges périurbain','Navette aéroport de Limoges'],
  CA_GRAND_DAX:['Couralin'], MACS:['Yégo'], BISCARROSSE:['Biscabus'],
  LANDES:['Cars des Landes','Côte Landes Nature','Escape Tè']
};
const offerMetadata = {
  "agen": {
    "routes": 70,
    "stops": 833,
    "south": 44.063117,
    "north": 44.30591,
    "west": 0.48322,
    "east": 0.891355,
    "modes": [
      3
    ]
  },
  "sarlat": {
    "routes": 2,
    "stops": 66,
    "south": 44.858058,
    "north": 44.921463,
    "west": 1.205513,
    "east": 1.238247,
    "modes": [
      3
    ]
  },
  "filbus": {
    "routes": 1,
    "stops": 21,
    "south": 46.403446,
    "north": 46.420761,
    "west": -0.223052,
    "east": -0.197238,
    "modes": [
      3
    ]
  },
  "respire": {
    "routes": 1,
    "stops": 8,
    "south": 46.193866,
    "north": 46.205818,
    "west": -1.367423,
    "east": -1.355311,
    "modes": [
      3
    ]
  },
  "navette30": {
    "routes": 1,
    "stops": 2,
    "south": 44.826015,
    "north": 44.830345,
    "west": -0.700815,
    "east": -0.556914,
    "modes": [
      3
    ]
  },
  "rrtl": {
    "routes": 376,
    "stops": 2444,
    "south": 43.481013,
    "north": 44.659347,
    "west": -1.4903566,
    "east": 0.74641,
    "modes": [
      3
    ]
  }
};
