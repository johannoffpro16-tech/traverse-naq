#!/bin/zsh
set -u
cd -- "${0:A:h}"

server_url='http://127.0.0.1:8000'
health_url="${server_url}/api/health"

# Ne jamais tuer un autre service qui aurait pris le port 8000.
existing_pid="$(/usr/sbin/lsof -tiTCP:8000 -sTCP:LISTEN 2>/dev/null | head -n 1)"
if [[ -n "$existing_pid" ]]; then
  existing_cwd="$(/usr/sbin/lsof -a -p "$existing_pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')"
  if [[ "$existing_cwd" == "$PWD" ]]; then
    echo "Redémarrage de Traverse en arrière-plan…"
    kill -TERM "$existing_pid" 2>/dev/null || true
    for attempt in {1..40}; do
      kill -0 "$existing_pid" 2>/dev/null || break
      sleep 0.25
    done
    if kill -0 "$existing_pid" 2>/dev/null; then
      echo "Le serveur Traverse ne s’est pas arrêté. Ferme son processus avant de réessayer."
      read -k 1 '?Appuie sur une touche pour fermer…'
      exit 1
    fi
  else
    echo "Le port 8000 est déjà utilisé par un autre programme ; je ne l’arrête pas."
    open "$server_url"
    read -k 1 '?Appuie sur une touche pour fermer…'
    exit 1
  fi
fi

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  if [[ -s otp-data/graph.obj ]]; then
    docker compose --profile routing up -d otp || echo "OpenTripPlanner ne démarre pas ; les autres fonctions de Traverse restent disponibles."
    export TRAVERSE_OTP_URL='http://127.0.0.1:8080/otp/gtfs/v1'
  else
    echo "Graphe OTP absent : Traverse démarre sans les itinéraires vélo + transports."
  fi
else
  echo "Docker Desktop n’est pas démarré : le mode vélo + transports restera indisponible."
fi

log_file="$PWD/transit-server.log"
nohup python3 -m transit.server --host 127.0.0.1 --port 8000 >> "$log_file" 2>&1 < /dev/null &
server_pid=$!

for attempt in {1..40}; do
  if curl --fail --silent --max-time 1 "$health_url" >/dev/null 2>&1; then
    echo "Traverse est lancé en arrière-plan (PID $server_pid)."
    echo "Journal : $log_file"
    open "$server_url"
    exit 0
  fi
  if ! kill -0 "$server_pid" 2>/dev/null; then
    break
  fi
  sleep 0.25
done

echo "Traverse n’a pas répondu sur le port 8000. Dernières lignes du journal :"
tail -n 30 "$log_file" 2>/dev/null || true
read -k 1 '?Appuie sur une touche pour fermer…'
exit 1
