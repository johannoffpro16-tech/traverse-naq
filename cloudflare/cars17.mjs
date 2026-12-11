export const cars17Agency = 'CHARENTE_MARITIME:Operator:17'

// Configure the passenger VehiclePositions feed supplied for this network.
// The URL can contain a producer-issued token and must stay server-side.
export function cars17Positions(env) {
  const url = env.TRAVERSE_CARS17_VP_URL?.trim()
  if (!url || !URL.canParse(url) || new URL(url).protocol !== 'https:') return null
  return {
    id: 'cars17', name: 'Cars régionaux de Charente-Maritime', network_id: cars17Agency,
    source_page: 'https://www.keolislittoral.com/hubup', vehicles_url: url,
    position_source: 'Cars régionaux de Charente-Maritime · GTFS-RT',
    require_vehicle_timestamp: true,
    route_map: {
      'klittoral_V125:RTE:142': 'CHARENTE_MARITIME:Line:4820',
      'ocecars_V29:RTE:150': 'CHARENTE_MARITIME:Line:4808',
      'klittoral_V125:RTE:154': 'CHARENTE_MARITIME:Line:4842'
    },
    // This school service has a public passenger page but no native timetable.
    line_labels: { 'klittoral_V125:RTE:1451': '1451' }
  }
}
