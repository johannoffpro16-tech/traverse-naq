// Catalogued by transport.data.gouv.fr. Labels and extents come from each producer’s companion GTFS.
const regionalFeeds = [
  {
    id: "agen",
    name: "Tempo Bus · Agen",
    network: "live:agen",
    url: "/regional-data/agen",
    source: "https://transport.data.gouv.fr/datasets/agen-gtfs-urbain",
    producer: "Tempo Bus",
    licence: "lov2",
    bounds: [[44.0481, 0.4682], [44.3209, 0.9064]],
    lines: {
      "DIM2": ["DIM2", "FF5E5E"],
      "GAUJ": ["GAUJ", "C95266"],
      "L01": ["L01", "FE5850"],
      "L02": ["L02", "0080FF"],
      "L03": ["L03", "FF00FF"],
      "L04": ["L04", "008000"],
      "L05": ["L05", "FF8000"],
      "L06": ["L06", "8000FF"],
      "L07": ["L07", "00FF40"],
      "NCB1": ["NCB1", "CADB2B"],
      "S101": ["S101", "FF0000"],
      "S102": ["S102", "FF0000"],
      "S103": ["S103", "FF0000"],
      "S104": ["S104", "FF0000"],
      "S105": ["S105", "FF0000"],
      "S106": ["S106", "FF0000"],
      "S107": ["S107", "FF0000"],
      "S108": ["S108", "FF0000"],
      "S109": ["S109", "FF0000"],
      "S110": ["S110", "FF0000"],
      "S111": ["S111", "FF0000"],
      "S112": ["S112", "FF0000"],
      "S201": ["S201", "00FF00"],
      "S202": ["S202", "00FF00"],
      "S203": ["S203", "00FF00"],
      "S204": ["S204", "FF0000"],
      "S205": ["S205", "FF0000"],
      "S206": ["S206", "FF0000"],
      "S207": ["S207", "FF0000"],
      "S208": ["S208", "FF0000"],
      "S209": ["S209", "00FF00"],
      "S210": ["S210", "00FF00"],
      "S211": ["S211", "FF0000"],
      "S212": ["S212", "00FF00"],
      "S213": ["S213", "00FF00"],
      "S214": ["S214", "FF0000"],
      "S215": ["S215", "FF0000"],
      "S216": ["S216", "00FF40"],
      "S217": ["S217", "00FF40"],
      "S218": ["S218", "00FF00"],
      "S219": ["S219", "00FF00"],
      "S301": ["S301", "FF0000"],
      "S302": ["S302", "800000"],
      "S303": ["S303", "FF0000"],
      "S304": ["S304", "FF0000"],
      "S305": ["S305", "FF0000"],
      "S306": ["S306", "FF0000"],
      "S307": ["S307", "FF0000"],
      "S308": ["S308", "FF0000"],
      "S309": ["S309", "FF0000"],
      "S310": ["S310", "FF0000"],
      "S311": ["S311", "FF0000"],
      "S312": ["S312", "FF0000"],
      "S401": ["S401", "FF0000"],
      "S402": ["S402", "FF0000"],
      "S403": ["S403", "FF0000"],
      "S404": ["S404", "FF0000"],
      "S405": ["S405", "FF0000"],
      "S406": ["S406", "FF0000"],
      "S407": ["S407", "FF0000"],
      "S408": ["S408", "FF0000"],
      "S409": ["S409", "FF0000"],
      "S410": ["S410", "FF0000"],
      "S411": ["S411", "FF0000"],
      "S412": ["S412", "FF0000"],
      "S413": ["S413", "FF0000"],
      "S414": ["S414", "FF0000"],
      "S415": ["S415", "FF0000"],
      "S416": ["S416", "FF0000"],
      "S417": ["S417", "FF0000"],
    }
  },
  {
    id: "saintes",
    name: "BUSS · Saintes",
    network: "CA_SAINTES:Operator:RDSAINTES",
    url: "https://zenbus.net/gtfs/rt/poll.proto?dataset=buss-cdasaintes",
    source: "https://transport.data.gouv.fr/datasets/horaires-theoriques-et-temps-reel-du-reseau-buss-saintes-gtfs-gtfs-rt",
    producer: "Zenbus",
    licence: "odc-odbl",
    bounds: [[45.6282, -0.834], [45.8376, -0.3605]],
    lines: {
      "zenbus:Line:482840002:LOC": ["B", "2979FF"],
      "zenbus:Line:469580007:LOC": ["A", "FF6D00"],
      "zenbus:Line:463970003:LOC": ["C", "6F2DA8"],
      "zenbus:Line:6020045843988480:LOC": ["L09HC", "333366"],
      "zenbus:Line:4846561189167104:LOC": ["L16HC", "333366"],
      "zenbus:Line:6061716589772800:LOC": ["NAV_Q", "336666"],
      "zenbus:Line:5655741818994688:LOC": ["RPI 35", "00BF63"],
      "zenbus:Line:6600113322459136:LOC": ["NAV_A", "339933"],
      "zenbus:Line:5340697109463040:LOC": ["RPI 33", "00BF63"],
      "zenbus:Line:5112872012087296:LOC": ["L18", "333366"],
      "zenbus:Line:6387340944605184:LOC": ["L11", "333366"],
      "zenbus:Line:4700635313209344:LOC": ["L9", "333366"],
      "zenbus:Line:5517036387041280:LOC": ["L6", "333366"],
      "zenbus:Line:6583809626603520:LOC": ["L12", "333366"],
      "zenbus:Line:5005878907371520:LOC": ["L14", "333366"],
      "zenbus:Line:5018425479921664:LOC": ["L2", "333366"],
      "zenbus:Line:4678499588636672:LOC": ["L7", "333366"],
      "zenbus:Line:4990610835505152:LOC": ["L20", "333366"],
      "zenbus:Line:6555075053879296:LOC": ["L1", "333366"],
      "zenbus:Line:5889330762481664:LOC": ["L15", "333366"],
      "zenbus:Line:4729172451655680:LOC": ["RPI 41", "00BF63"],
      "zenbus:Line:6511208539619328:LOC": ["RPI 37", "00BF63"],
      "zenbus:Line:5334917157224448:LOC": ["RPI 38", "00BF63"],
      "zenbus:Line:5768778748002304:LOC": ["L17", "333366"],
      "zenbus:Line:4769414919487488:LOC": ["L16", "333366"],
      "zenbus:Line:4946613626732544:LOC": ["C+", "B700B5"],
      "zenbus:Line:5847778665168896:LOC": ["RPI 34", "00BF63"],
      "zenbus:Line:4684295948992512:LOC": ["L13", "333366"],
      "zenbus:Line:4858923900207104:LOC": ["A_B_C", "009999"],
      "zenbus:Line:5316368099442688:LOC": ["L19", "333366"],
      "zenbus:Line:6013924609622016:LOC": ["RPI 36", "00BF63"],
      "zenbus:Line:4758574388477952:LOC": ["L3", "333366"],
      "zenbus:Line:4860970670227456:LOC": ["L07HC", "333366"],
      "zenbus:Line:5479864732745728:LOC": ["L06_TAD", "FF3399"],
      "zenbus:Line:6616817792450560:LOC": ["RPI 39", "00BF63"],
      "zenbus:Line:6356451237822464:LOC": ["L8", "333366"],
      "zenbus:Line:4873911540908032:LOC": ["L13HC", "333366"],
      "zenbus:Line:4917472961495040:LOC": ["L05HC", "333366"],
      "zenbus:Line:5301388289507328:LOC": ["L21", "333366"],
      "zenbus:Line:4636451594567680:LOC": ["Charriers", "0033CC"],
      "zenbus:Line:4845535883165696:LOC": ["TAD", "6D4C41"],
      "zenbus:Line:6116510742347776:LOC": ["L5", "333366"],
      "zenbus:Line:5243912470921216:LOC": ["RPI 32", "00BF63"],
      "zenbus:Line:4844465832329216:LOC": ["SCO_3", "D26C06"],
      "zenbus:Line:6453133099139072:LOC": ["L4", "333366"],
      "zenbus:Line:5919712102842368:LOC": ["SCO_5", "D26C06"],
      "zenbus:Line:4922491244904448:LOC": ["SCO_2", "D26C06"],
      "zenbus:Line:4911775972589568:LOC": ["SCO_4", "D26C06"],
      "zenbus:Line:4789313435860992:LOC": ["SCO_6", "D26C06"],
      "zenbus:Line:4795297315160064:LOC": ["SCO_7", "D26C06"],
      "zenbus:Line:5885429636136960:LOC": ["L03_TAD", "CC6633"],
      "zenbus:Line:4793812195999744:LOC": ["L18HC", "333366"],
      "zenbus:Line:6480967972683776:LOC": ["RPI_3035", "C40606"],
      "zenbus:Line:5888437140848640:LOC": ["RPI 31", "00BF63"],
      "zenbus:Line:4837514293542912:LOC": ["SCO_1", "D26C06"],
    }
  },
  {
    id: "oloron",
    name: "La Navette · Oloron-Sainte-Marie",
    network: "CA_HAUT_BEARN:Operator:TPO",
    url: "https://zenbus.net/gtfs/rt/poll.proto?dataset=oloron",
    source: "https://transport.data.gouv.fr/datasets/horaires-theoriques-et-temps-reel-du-reseau-oloron-sainte-marie-la-navette-gtfs-gtfs-rt",
    producer: "Zenbus",
    licence: "odc-odbl",
    bounds: [[43.1406, -0.6724], [43.2323, -0.5656]],
    lines: {
      "zenbus:Line:518340002:LOC": ["1", "E9D205"],
      "zenbus:Line:525740001:LOC": ["2", "4BC845"],
      "zenbus:Line:547050001:LOC": ["3", "1B91D9"],
      "zenbus:Line:5073745767038976:LOC": ["A", "E65195"],
      "zenbus:Line:5172091324203008:LOC": ["B", "235C4C"],
      "zenbus:Line:5190050797060096:LOC": ["C", "00999D"],
      "zenbus:Line:5129214934122496:LOC": ["D", "E54D0F"],
    }
  },
  {
    id: "sarlat",
    name: "Sarlat Bus",
    network: "live:sarlat",
    url: "https://zenbus.net/gtfs/rt/poll.proto?dataset=Sarlat",
    source: "https://transport.data.gouv.fr/datasets/horaires-theoriques-et-temps-reel-du-reseau-sarlatbus-gtfs-gtfs-rt",
    producer: "Zenbus",
    licence: "odc-odbl",
    bounds: [[44.8431, 1.1905], [44.9365, 1.2532]],
    lines: {
      "zenbus:Line:723780009:LOC": ["A", "1C58CE"],
      "zenbus:Line:725660008:LOC": ["B", "F67904"],
    }
  },
  {
    id: "filbus",
    name: "Fil Bus · Saint-Maixent-l’École",
    network: "live:filbus",
    url: "https://zenbus.net/gtfs/rt/poll.proto?dataset=filbussaintmaixent",
    source: "https://transport.data.gouv.fr/datasets/fil-bus-saint-maixentais",
    producer: "COMMUNAUTE DE COMMUNES HAUT VAL DE SEVRE",
    licence: "lov2",
    bounds: [[46.3884, -0.2381], [46.4358, -0.1822]],
    lines: {
      "zenbus:Line:4801814175154176:LOC": ["FILB", "F1592A"],
    }
  },
  {
    id: "respire",
    name: "RespiRé · Île de Ré",
    network: "live:respire",
    url: "https://zenbus.net/gtfs/rt/poll.proto?dataset=iledere75923021",
    source: "https://transport.data.gouv.fr/datasets/horaires-theoriques-et-temps-reel-du-reseau-respire-ile-de-re-gtfs-gtfs-rt",
    producer: "Zenbus",
    licence: "odc-odbl",
    bounds: [[46.1789, -1.3824], [46.2208, -1.3403]],
    lines: {
      "zenbus:Line:359830013:LOC": ["A", "A9627E"],
    }
  },
  {
    id: "navette30",
    name: "30’Direct · Bordeaux Aéroport",
    network: "live:navette30",
    url: "https://zenbus.net/gtfs/rt/poll.proto?dataset=bordeaux-navettes-aeroport",
    source: "https://transport.data.gouv.fr/datasets/horaires-theoriques-et-temps-reel-du-reseau-bordeaux-navettes-aeroport-30-direct-gtfs-gtfs-rt",
    producer: "Zenbus",
    licence: "odc-odbl",
    bounds: [[44.811, -0.7158], [44.8453, -0.5419]],
    lines: {
      "zenbus:Line:215530003:LOC": ["30D", "522465"],
    }
  },
];

const regionalCache = new Map();

function regionalVehicles(message, feed, now) {
  if (!message.header || message.header.incrementality === 1) throw Error('Format de flux non pris en charge');
  const generated = Number(message.header.timestamp);
  if (!generated || now - generated > 900 || generated > now + 60) throw Error('Flux périmé');
  const vehicles = [];
  for (const entity of message.entity) {
    const v = entity.vehicle;
    if (entity.isDeleted || !v?.position || !Object.hasOwn(v, 'timestamp')) continue;
    const timestamp = Number(v.timestamp);
    const {latitude: lat, longitude: lon} = v.position;
    if (!Number.isFinite(timestamp) || timestamp > now + 60 || now - timestamp > 900 ||
        !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180 ||
        (lat === 0 && lon === 0)) continue;
    const raw = v.trip?.routeId;
    const line = Object.hasOwn(feed.lines, raw) ? feed.lines[raw] : [];
    const key = v.vehicle?.id || entity.id;
    if (!key) continue;
    vehicles.push({
      id: feed.id + ':' + key, network: feed.network, network_name: feed.name,
      mode: 3, line: line[0] || null, color: line[1], raw_route: raw,
      lat, lon, timestamp, position_source: feed.producer + ' · GTFS-RT',
      vehicle_label: v.vehicle?.label || null, trip_id: v.trip?.tripId || null,
      bearing: Object.hasOwn(v.position, 'bearing') && v.position.bearing >= 0 && v.position.bearing < 360 ? v.position.bearing : null,
      speed: Object.hasOwn(v.position, 'speed') && v.position.speed >= 0 ? v.position.speed : null
    });
  }
  return vehicles;
}

function readRegionalFeed(feed) {
  const cached = regionalCache.get(feed.id);
  if (cached && Date.now() < cached.until) return cached.request;
  const request = Promise.all([import('./gtfs-positions.mjs'), fetch(feed.url, {signal: AbortSignal.timeout(9000)})])
    .then(async ([bindings, response]) => {
      if (!response.ok) throw Error('Source indisponible');
      const data = await response.arrayBuffer();
      if (data.byteLength > 8 * 1024 * 1024) throw Error('Flux trop volumineux');
      const message = bindings.default.transit_realtime.FeedMessage.decode(new Uint8Array(data));
      return regionalVehicles(message, feed, Date.now() / 1000);
    });
  regionalCache.set(feed.id, {request, until: Date.now() + 30000});
  return request;
}

function localRouteForPosition(vehicle, routes) {
  if (!vehicle.raw_route) return null;
  const prefix = vehicle.network.split(':')[0] + ':Line:';
  const exact = routes.find(r => r.agency === vehicle.network && r.id === prefix + vehicle.raw_route);
  if (exact) return exact;
  if (!vehicle.line) return null;
  const matching = routes.filter(r => r.agency === vehicle.network && r.name === vehicle.line);
  return matching.length === 1 ? matching[0] : null;
}
