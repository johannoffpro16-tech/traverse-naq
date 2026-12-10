#!/bin/zsh
set -euo pipefail
cd -- "${0:A:h}"

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  echo "Docker Desktop est nécessaire pour construire le graphe OpenTripPlanner."
  echo "Installe et démarre Docker Desktop, puis relance ce fichier."
  if [[ -t 0 ]]; then
    read -k 1 '?Appuie sur une touche pour fermer…'
  fi
  exit 1
fi

mkdir -p otp-data
fetch() {
  local url="$1" destination="$2"
  if [[ ! -s "$destination" ]]; then
    echo "Téléchargement de ${destination:t}…"
    curl --fail --location --retry 3 --connect-timeout 20 "$url" -o "$destination.part"
    mv "$destination.part" "$destination"
  fi
}

if [[ ! -s otp-data/naq-aggregated-gtfs.zip ]]; then
  if [[ -s ../work/region.zip ]]; then
    cp ../work/region.zip otp-data/naq-aggregated-gtfs.zip
  else
    fetch 'https://www.pigma.org/public/opendata/nouvelle_aquitaine_mobilites/publication/naq-aggregated-gtfs.zip' otp-data/naq-aggregated-gtfs.zip
  fi
fi
if [[ ! -s otp-data/sncf-gtfs.zip ]]; then
  if [[ -s ../work/sncf.zip ]]; then
    cp ../work/sncf.zip otp-data/sncf-gtfs.zip
  else
    fetch 'https://eu.ftp.opendatasoft.com/sncf/plandata/Export_OpenData_SNCF_GTFS_NewTripId.zip' otp-data/sncf-gtfs.zip
  fi
fi

echo "Préparation du GTFS pour les réseaux de Gironde…"
python3 -m transit.otp_feed otp-data/naq-aggregated-gtfs.zip otp-data/otp-gironde-gtfs.zip

fetch 'https://download.geofabrik.de/europe/france/aquitaine/aquitaine-latest.osm.pbf' otp-data/aquitaine.osm.pbf

echo "Construction du graphe de transport pour la Gironde, avec les rues de l’extrait Aquitaine et les horaires SNCF. Cela peut durer plusieurs minutes."
docker compose --profile routing run --rm otp --build --save
echo "Graphe construit. Lance maintenant Lancer.command pour ouvrir Traverse avec OTP."
if [[ -t 0 ]]; then
  read -k 1 '?Appuie sur une touche pour fermer…'
fi
