# Traverse · Nouvelle-Aquitaine

Une première version régionale du projet TBM : carte, réseaux, lignes, arrêts,
horaires théoriques, favoris, positions des véhicules, perturbations et vélos.
Le nom Traverse est une proposition de travail. Projet indépendant des opérateurs.
L’interface reprend une palette indigo et cyan inspirée des références régionales
fournies, sans reprendre leurs logos ni laisser penser à une affiliation officielle.

## Démarrer

Décompresser l’archive, ouvrir un terminal dans le dossier `traverse`, puis :

```sh
python3 -m transit.server
```

Ouvrir **http://127.0.0.1:8000**. Sur Mac, `Lancer.command` lance le même serveur.
L’application ne s’ouvre pas par double-clic sur `index.html` : son API est nécessaire.
Python **3.9 minimum**, 3.11 ou plus récent conseillé pour une nouvelle installation.
L’archive contient déjà une base régionale avec les horaires : aucun import initial requis.
La carte et les horaires fonctionnent sans module Python supplémentaire.

Pour décoder les positions et alertes GTFS-RT, installer le module dans un environnement virtuel :

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install gtfs-realtime-bindings==2.2.0
python -m transit.server
```

La connexion Internet reste nécessaire pour le fond de carte, les positions,
les perturbations et les disponibilités vélo. La base locale conserve les
horaires et tracés importés, mais n’est pas un système de cartes hors connexion.
Les données évoluent : l’instantané fourni a été récupéré le **9 décembre 2026**.

## Disponible dans cette version

| Fonction | Couverture et limites |
| --- | --- |
| Réseaux, lignes, arrêts | 49 identifiants de réseaux/agences du flux régional fourni ; certains regroupent des offres scolaires ou spécialisées |
| Carte | 1 787 lignes, 27 642 points d’arrêt, 6 466 variantes de tracés ; tracés simplifiés pour l’affichage |
| Recherche | Réseaux et arrêts dans toute la source ; lignes au sein du réseau sélectionné ; accents ignorés |
| Autour de moi | Géolocalisation à la demande ; arrêts proches, durée de marche estimée et prochains passages avec distinction entre prévision temps réel et horaire théorique ; départ direct depuis l’arrêt choisi |
| Prochains passages | Horaires théoriques et prévisions distingués ; connecteurs GTFS-RT TBM, Möbius, Vitalis, Txik Txak et TAC ; connecteur SIRI pour les jeux régionaux configurés |
| Itinéraires en transports | Calcul d’adresse à adresse par Transitous/MOTIS ; temps réel Traverse superposé quand la course GTFS correspond exactement, ou quand ligne, arrêts et horaires forment une correspondance unique ; options triables par durée, marche ou changements |
| Véhicules | Positions TBM ; requêtes SIRI sur une ligne sélectionnée lorsque sa référence est observée dans le flux ; aucune position déduite des horaires |
| Perturbations | Alertes GTFS-RT TBM et Txik Txak ; SIRI SituationExchange régional ; périodes d’activité filtrées |
| Vélos | Connecteurs GBFS Bordeaux, Angoulême, Cognac, Royan, Saintes, Brive, Périgueux, Libourne, Niort et Pau ; l’accès effectif et la fraîcheur dépendent de chaque service |
| Favoris | Arrêts enregistrés dans le navigateur, sans compte |
| Téléphone et ordinateur | Interface adaptée aux deux formats |
| Données et couverture | Tableau consultable dans l’application, avec les fonctions raccordées pour chaque réseau |

Les points d’arrêt sont des quais, et ne correspondent pas tous à des stations
distinctes. Deux quais peuvent porter le même nom. Les lignes incluent les
variantes et offres scolaires présentes dans le fichier source.

## Limites actuelles

- La couverture d’itinéraires dépend des données et de l’emprise disponibles dans Transitous ; l’absence de résultat ne signifie pas nécessairement qu’aucun service n’existe.
- Les horaires d’itinéraire viennent du calcul Transitous. Le temps réel local les complète par identifiant GTFS exact, ou par une correspondance unique de ligne, arrêts et horaires lorsque le flux a changé d’identifiants. Les retards n’entraînent pas encore un nouveau calcul d’itinéraire ; une correspondance est signalée comme probablement manquée seulement si les deux horaires réels sont disponibles.
- Le temps de marche affiché autour de l’utilisateur est une estimation à partir de la distance directe ; il ne remplace pas un cheminement piéton calculé sur le réseau viaire.
- Les cheminements piétons en gare et les marges de correspondance dépendent du graphe et des horaires du moteur.
- Étendre les rapprochements des flux producteurs, notamment TAC, dont le référentiel propre ne correspond pas encore aux courses de l’agrégat. Les flux SIRI restent utilisables lorsque leurs références sont exploitables.
- Étendre la couverture des positions SIRI : un réseau peut publier les prochains passages sans fournir de coordonnées de véhicules.
- Regroupement des quais et présentation des directions par station.
- Enrichissement de l’accessibilité : un champ GTFS ne suffit pas à garantir l’accessibilité d’un trajet.

La consultation des fonctions existantes se fait dans l’application. La couverture
totale du temps réel régional n’est pas promise : elle nécessite des connecteurs
et parfois des accès que ce code ne fournit pas.

## Actualiser les données

Arrêter le serveur avant de remplacer la base, puis :

```sh
python3 -m transit.gtfs --schedules
python3 -m transit.aliases
```

Ou utiliser une archive officielle déjà téléchargée :

```sh
python3 -m transit.gtfs --zip /chemin/naq-aggregated-gtfs.zip --schedules
python3 -m transit.aliases
```

L’import télécharge la source officielle avec un délai maximal explicite,
construit une base temporaire, la vérifie et remplace la base précédente à la fin.
Un échec ne détruit pas la base précédente. Prévoir de l’espace pour l’archive,
son traitement, la base actuelle et la nouvelle base (plus d’un gigaoctet au total).
Le mode sans `--schedules` produit une carte plus légère et désactive clairement
les horaires dans l’interface. Il ne faut pas l’utiliser si l’on veut conserver les départs.

L’import accepte une autre archive GTFS avec `--zip`, mais **remplace** le jeu
existant. Après chaque nouvel import régional, ajouter le GTFS officiel SNCF Voyageurs avec `python3 -m transit.rail /chemin/sncf.zip data/region.sqlite`. Source ferroviaire (ODbL et conditions spécifiques) : https://transport.data.gouv.fr/datasets/horaires-sncf. Les quais ferroviaires sont retenus à moins de 750 m d’un arrêt régional.
Les `route_id`, `stop_id` et `trip_id` complets sont conservés sans couper les préfixes.

## Organisation

```text
transit/gtfs.py       import GTFS et simplification des tracés
transit/store.py      requêtes spatiales, calendriers et horaires
transit/realtime.py   connecteurs positions et perturbations GTFS-RT
transit/predictions.py prévisions, retards, suppressions et repli théorique
transit/siri.py       SIRI 2.0 : ET, SM, VM et SX
transit/transport.py  cache HTTP et quota partagés entre les processus
transit/aliases.py    validation des correspondances entre référentiels
transit/bikes.py      connecteurs GBFS 2 et 3
transit/server.py     API WSGI et serveur local
config/              sources et correspondances explicitement configurées
web/                 interface, styles, JavaScript et Leaflet local
data/region.sqlite   instantané régional prêt à consulter
data/aliases.json    correspondances validées des producteurs
tests/               tests de comportement
```

## API

| Adresse | Utilisation |
| --- | --- |
| `/api/health` | État du service et provenance de l’import |
| `/api/networks` | Réseaux, emprises, nombres de lignes et capacités raccordées |
| `/api/routes?network=...` | Lignes d’un réseau |
| `/api/route?id=...` | Détail et variantes de tracé d’une ligne |
| `/api/stops?bbox=ouest,sud,est,nord&network=...` | Arrêts dans la zone, limite et indicateur de troncature |
| `/api/stops?q=...` | Recherche d’arrêt sans distinction d’accents |
| `/api/stop?id=...` | Arrêt et lignes desservies |
| `/api/departures?id=...` | Prochains passages, avec nature théorique/prévision/suppression et état des sources |
| `/api/live?network=...&route=...` | Positions récentes et état de chaque source ; ligne nécessaire au connecteur SIRI |
| `/api/alerts?network=...` | Alertes actives des sources connectées |
| `/api/bikes?network=...` | Stations et disponibilités vélo |

Encoder les paramètres avec `URLSearchParams`. `network` est l’identifiant d’agence
GTFS complet. Les requêtes SQLite utilisent des paramètres liés.

## Ajouter un connecteur temps réel

`config/realtime.json` contient un tableau d’adaptateurs GTFS-RT. Pour chaque
source, indiquer `id`, `name`, `network_id`, `vehicles_url`, `source_page`,
éventuellement `alerts_url` et une correspondance de lignes :

- `route_prefix` uniquement si la correspondance est démontrée par les deux sources ;
- sinon `route_map`, dictionnaire explicite des identifiants du flux vers ceux du GTFS.

Le serveur vérifie que la ligne existe et appartient au réseau déclaré. Une ligne
non rapprochée reste signalée par `?`, sans inventer de correspondance. Les flux
différentiels sont refusés : un collecteur persistant serait nécessaire.
Le connecteur TBM utilise les ressources publiques référencées par le PAN, sans
chercher une clé dans du HTML. Le paramètre d’accès GBFS Bordeaux inclus dans
la configuration est celui publié ouvertement par Bordeaux Métropole.
Ne pas placer de clé privée dans `web/`.

## Temps réel régional : fonctionnement et état vérifié

Les connecteurs GTFS-RT et SIRI sont activés dans les fiches d’arrêt. Les
prévisions se rafraîchissent automatiquement toutes les 30 secondes lorsque
la fiche reste ouverte. Les passages retardés dont l’heure théorique est déjà
dépassée restent recherchés sur une fenêtre de trois heures.

- GTFS-RT : prise en charge des heures absolues, retards explicitement fournis,
  propagation du retard, interruption de propagation par `NO_DATA`, courses
  supprimées et arrêts non desservis. Les versions différentielles sont refusées.
- SIRI : EstimatedTimetable pour les prévisions, StopMonitoring en recours
  ponctuel, SituationExchange pour les perturbations et VehicleMonitoring sur
  une ligne sélectionnée. Les références `:LOC` et `ServiceJourney` sont
  rapprochées des identifiants régionaux uniquement si la ligne existe.
- Un appel HTTP réussi ne suffit pas : la livraison SIRI, ses erreurs éventuelles,
  son horodatage et les références sont contrôlés. Les réponses concaténant
  plusieurs enveloppes SOAP sont prises en charge.
- Les valeurs sans mesure ou prévision exploitable restent identifiées comme
  théoriques. Les champs absents ne sont pas interprétés comme un retard nul.

Lors des vérifications du 9 décembre 2026, de véritables prévisions ont été
rapprochées pour Möbius et Vitalis dans l’API de l’application. Le flux direct
Txik Txak a fourni des mises à jour de courses ; une consultation ultérieure a
rencontré une indisponibilité, correctement signalée. Le flux TAC était vide au
moment du contrôle et ses correspondances GTFS restent incomplètes.

Une réponse SIRI groupée a fourni des courses d’Angoulême, Poitiers et du Pays
basque. Le décodage de SituationExchange a permis de rapprocher des alertes
pour Tanlib, BAIA, les cars de Dordogne, Yélo, Calibus, Evalys et MOVIMA.
Ces observations ne garantissent pas la disponibilité permanente de ces sources.

`config/siri.json` décrit les 17 jeux régionaux interrogés à la demande ; un jeu
peut contenir plusieurs agences. Un connecteur configuré ne signifie pas que
toutes ses fonctions disposent de données à toute heure. Le tableau de couverture
dans l’application et les messages des fiches distinguent ces cas.

### Quotas et clé facultative

L’accès public NAM documenté est limité à une requête toutes les 30 secondes.
Traverse réserve un intervalle de 31 secondes, partagé entre services et processus,
dans `data/runtime.sqlite`. Un changement de réseau ou l’ouverture d’une autre
fonction peut donc afficher une attente de quota. Les horaires théoriques
restent disponibles. Ne pas supprimer ce cache pour contourner une limite.

Un accès authentifié peut être demandé au fournisseur depuis son portail ; il
nécessite un compte et une approbation. Cette démarche n’a pas été effectuée.
Si une clé est obtenue, définir **côté serveur uniquement**
`TRAVERSE_OKINA_API_KEY`. L’application utilisera l’en-tête d’authentification
et conservera un intervalle de dix secondes. La clé n’est pas envoyée au navigateur.

Le fichier `data/aliases.json` est lié à l’empreinte de l’agrégat. Après un nouvel
import, exécuter `python3 -m transit.aliases` pour renouveler les correspondances.
Les coordonnées peuvent différer entre exports : l’ordre des arrêts, les heures,
les références de course et de ligne, puis le nom ou les coordonnées de chaque
quai sont contrôlés. Les correspondances de quais ambiguës sont exclues.

`data/runtime.sqlite` est un cache généré au lancement, non fourni dans l’archive.
Il peut contenir des réponses de transport, mais n’enregistre pas les secrets
d’authentification dans ses clés : celles-ci sont hachées.

## Hébergement

Le serveur intégré est prévu pour le développement local. Pour un hébergement Unix :

```sh
python -m pip install -r requirements.txt
gunicorn --bind 0.0.0.0:8000 --workers 2 --threads 4 transit.server:application
```

Prévoir un disque persistant pour SQLite et un accès HTTPS devant le service.
Choisir les ressources après mesure de la fréquentation ; cette version ne dispose
ni de collecteur permanent, ni de cache Redis. Le cache HTTP et les réservations
de quota sont partagés sur le même disque via SQLite. Pour plusieurs machines,
un collecteur central ou un mécanisme de quota distribué serait nécessaire.

## Publier avec Netlify et Cloudflare Workers

Netlify publie l’interface. Le Worker sert les horaires régionaux à partir de
fichiers statiques, consulte les producteurs pour le temps réel et appelle
Transitous pour les itinéraires, y compris vélo + transports. Après publication,
le Mac peut être éteint. L’API du projet répond sur
[son point de contrôle](https://traverse-naq-api.traverse-api-free.workers.dev/api/health).

**1. Préparer les horaires.** Depuis la racine du dépôt, si `data/region.sqlite`
et `data/aliases.json` correspondent déjà à la version à publier, générer les
fichiers avec `python3 scripts/prepare-worker-assets.py`. Si
`data/cloudflare-assets/gtfs/manifest.json` contient déjà cette version, passer
directement à l’étape 2.

Pour un premier déploiement depuis un clone vierge, ou pour **actualiser les
horaires**, exécuter ce bloc depuis la racine. Il télécharge l’agrégat régional,
ajoute les trains SNCF et recalcule les correspondances temps réel. Il prépare
le nouvel export dans un dossier distinct et conserve l’export précédent.

```sh
(
  set -e
  mkdir -p data
  lot=$(mktemp -d "$PWD/data/traverse-assets-XXXXXX")
  python3 -m venv .venv
  . .venv/bin/activate
  TRAVERSE_DB="$lot/region.sqlite" TRAVERSE_ALIASES="$lot/aliases.json" \
    TRAVERSE_BUILD_ALIASES=1 python -m transit.bootstrap
  python scripts/prepare-worker-assets.py --database "$lot/region.sqlite" \
    --aliases "$lot/aliases.json" --output "$lot/assets"
  if [ -d data/cloudflare-assets ]; then mv data/cloudflare-assets "$lot/precedent"; fi
  mv "$lot/assets" data/cloudflare-assets
)
```

**2. Publier l’API.** Installer Node.js 22.19 ou ultérieur avec npm. Depuis
`cloudflare/`, lancer les commandes suivantes. La connexion Wrangler est
nécessaire la première fois. Utiliser le compte Cloudflare du projet.

```sh
npm ci
npx wrangler login
npm run deploy
curl -fsS https://traverse-naq-api.traverse-api-free.workers.dev/api/health
```

Wrangler publie le code et les fichiers de `data/cloudflare-assets/` ensemble.
Après chaque actualisation, vérifier dans `/api/health` l’empreinte
`data.source_sha256` et la date `data.imported_at`. L’instantané du
9 décembre 2026 indique `data.valid_until = 20271207`, soit le 7 décembre
2027. C’est la dernière date du calendrier régional. Chaque ligne a ses
propres jours de circulation. L’actualisation des GTFS et la publication du
Worker sont manuelles dans ce dépôt.

**3. Relier Netlify.** Pour le projet `traverse-naq`, définir la variable de
build `TRAVERSE_API_URL` à `https://traverse-naq-api.traverse-api-free.workers.dev`
dans le contexte de production. Relancer le déploiement de `main`. Le
`netlify.toml` lance `node scripts/netlify-build.mjs` et publie le dossier
`web/`. Vérifier l’adresse de l’API dans les
[réglages publiés](https://traverse-naq.netlify.app/settings.js), puis ouvrir
une fiche d’arrêt et calculer un trajet. Les mises à jour ultérieures des
horaires sur le même Worker prennent effet dès son déploiement.

### Variante Python avec disque persistant sur Render

L’ancien hébergement utilise le même front Netlify et sert l’API Python depuis
Render. Pour utiliser cette variante :

1. Relier le dossier à un dépôt Git privé. Les bases SQLite locales, les caches,
   les fichiers OTP et les journaux sont exclus par `.gitignore` ; ne pas les
   ajouter au dépôt.
2. Créer le service Render depuis `render.yaml`. Son premier démarrage télécharge
   les GTFS régionaux et SNCF, construit la base et les correspondances temps
   réel dans le disque `/var/data`, puis lance l’API. Les démarrages suivants
   réutilisent ces fichiers persistants.
3. Le domaine Netlify `https://traverse-naq.netlify.app` est déjà inscrit comme
   origine autorisée dans le Blueprint Render.
4. Relier le même dépôt à Netlify, publier le dossier `web/`, puis définir
   `TRAVERSE_API_URL` avec l’URL HTTPS du service Render. Le script de build
   génère `web/settings.js` ; en local, ce fichier garde une API vide.

Le service Render préconfiguré est le plan Starter (512 Mo de mémoire) avec un
disque de 2 Go. Au tarif affiché le 10 décembre 2026, cela représente environ
7,50 $/mois (7 $ pour le service et 0,50 $ pour le disque), hors taxes ou
variation tarifaire. La mémoire du premier import doit être confirmée lors du
premier démarrage ; si le processus manque de mémoire, il faudra choisir un plan
supérieur. Un disque persistant Render n’est disponible que sur les services
payants et empêche le passage à plusieurs instances. L’import initial peut
prendre plusieurs minutes. Les données horaires sont initialisées une fois ;
leur actualisation périodique reste à automatiser.

Cette configuration prépare le déploiement, mais ne publie rien à elle seule :
il faut d’abord relier un dépôt Git, créer l’API Render et renseigner les deux
URL publiques dans les variables d’environnement. Le graphe OpenTripPlanner
local n’est pas inclus dans cette première mise en ligne ; les itinéraires de
transport utilisent Transitous/MOTIS comme dans l’application actuelle.

Le fond OpenStreetMap est configurable dans `web/settings.js`. Avant un usage
à grande échelle, sélectionner un fournisseur de tuiles adapté et respecter sa
politique d’utilisation. Ne pas précharger massivement les tuiles.

## Validation et limites techniques

```sh
python3 -m unittest discover -s tests -v
```

Les tests couvrent les exceptions de calendrier, les heures après minuit, le
changement d’heure, la séparation des réseaux, les échecs d’import, les sources
anciennes, les coordonnées nulles valides, les données vélo absentes, les erreurs
HTTP et la protection des requêtes. Les temps manquants ne sont pas interpolés.
L’import complet refuse les flux `frequencies.txt` pour éviter de présenter une
course modèle comme un départ exact. L’agrégat fourni ne contient pas ce fichier.
Un moteur d’itinéraires devra également gérer les correspondances, la marche,
les règles de réservation et les services flexibles ; ce n’est pas encore le cas.

Pas de statistiques de navigation ni de compte utilisateur. Les favoris restent
dans le stockage local du navigateur. Les requêtes de carte communiquent une
zone géographique au service et au fournisseur de tuiles, notamment lors de la
géolocalisation. Aucun enregistrement de position n’est ajouté par l’application.

## Sources et licences

Références consultées le 9 décembre 2026 :

- [Nouvelle-Aquitaine Mobilités, agrégat GTFS](https://transport.data.gouv.fr/datasets/arrets-horaires-et-parcours-theoriques-des-reseaux-nva-mobilite-agreges-1) : source du jeu régional, ODbL 1.0 et conditions particulières du producteur.
- [Nouvelle-Aquitaine Mobilités, catalogue PIGMA des offres](https://www.pigma.org/public/opendata/nouvelle_aquitaine_mobilites/offres_de_transport_nouvelle_aquitaine_mobilites.html) : références des sources de transport et vélos ; voir les licences et conditions de chaque service.
- [Bordeaux Métropole, réseau TBM](https://transport.data.gouv.fr/datasets/offres-de-services-bus-tram-et-scolaire-au-format-gtfs-netex-gtfs-rt-siri-lite) : positions et perturbations, Licence Ouverte mentionnée par le producteur.
- [Bordeaux Métropole, Le Vélo](https://transport.data.gouv.fr/datasets/station-le-velo-en-temps-reel-1) : disponibilité des stations, Licence Ouverte mentionnée par le producteur.
- [MobilityData, référence GTFS](https://gtfs.org/documentation/schedule/reference/) et [GTFS-RT](https://gtfs.org/documentation/realtime/reference/).
- [MobilityData, référence GBFS](https://gbfs.org/documentation/reference/).
- [Leaflet](https://leafletjs.com/) : version 1.9.4 fournie, licence BSD à deux clauses, voir `web/vendor/LEAFLET-LICENSE.txt`.
- [Leaflet.markercluster](https://github.com/Leaflet/Leaflet.markercluster/tree/v1.5.3) : version 1.5.3 fournie, licence MIT ; regroupement des marqueurs dans les zones denses.
- [OpenStreetMap](https://www.openstreetmap.org/copyright) : attribution visible sur la carte ; [politique des tuiles](https://operations.osmfoundation.org/policies/tiles/).
- [Geofabrik](https://download.geofabrik.de/europe/france/) : extraits OSM publics des anciennes régions Aquitaine et Poitou-Charentes, utilisés pour cette emprise réduite.
- [OpenTripPlanner 2.7](https://docs.opentripplanner.org/en/v2.7.0/Container-Image/) : image conteneur et construction/chargement du graphe ; voir aussi la [configuration de construction](https://docs.opentripplanner.org/en/v2.7.0/BuildConfiguration/) et les [modes vélo et transports](https://docs.opentripplanner.org/en/v2.7.0/RoutingModes/).
- [Transitous, API MOTIS 2](https://transitous.org/api/) : calcul des trajets en transports. L’API publique est fournie au mieux des possibilités, réservée aux projets open source non commerciaux et à usage raisonnable ; sa politique impose un User-Agent avec nom, version et contact, ainsi qu’un lien d’attribution visible vers [les sources Transitous](https://transitous.org/sources/). Configure `TRAVERSE_TRANSITOUS_CONTACT` avec une adresse de contact dédiée ou l’URL publique du projet avant de publier le service. Traverse demande `realtimeMode=OFF` pour calculer sur le référentiel d’horaires du moteur avant d’ajouter les correspondances temps réel locales.

La base dérivée fournie conserve sa provenance dans la table `metadata` (URL,
date d’import et SHA-256 de l’archive source). Redistribuer les données conformément
à leur licence ; le code applicatif original de cette version est proposé sous MIT.

## Vélo personnel et transports en local avec OpenTripPlanner

Avec le serveur Python, le mode « Mon vélo + transports » envoie les coordonnées des adresses au moteur
OTP, ou les coordonnées des arrêts choisis. Le graphe associe une copie filtrée
du GTFS agrégé limitée aux réseaux de Gironde, le GTFS SNCF et l’extrait routier
OSM Aquitaine (qui couvre une emprise plus large que le seul département). OTP
cherche un itinéraire
avec vélo personnel, stationnement vélo puis transports ; la préférence `SAFE`
favorise les itinéraires cyclables plus sûrs quand ces informations sont
renseignées dans OpenStreetMap. Les stationnements vélo issus d’OSM sont activés
à la construction du graphe.

Prérequis : Docker Desktop installé et démarré, et assez de mémoire et d’espace
disque disponibles. Le graphe n’est pas inclus dans le dossier. Double-
clique sur `Prepare-OTP.command` : il conserve l’archive régionale originale,
en crée une copie GTFS réduite aux réseaux de Gironde, avec les tracés simplifiés
à une tolérance de 20 m pour réduire l’usage mémoire, reprend l’archive SNCF et
télécharge l’extrait OSM Aquitaine depuis Geofabrik, puis construit `graph.obj`.
Cette opération télécharge environ 300 Mo d’OSM et peut prendre plusieurs minutes.
Le script limite la JVM
à 3 Go pour rester sous la limite mémoire Docker de 4 Gio affichée sur la machine
utilisée pour ce projet ; le build peut toutefois encore manquer de mémoire.
Ensuite, lance Traverse
avec `Lancer.command` ; il démarre OTP sur le port local 8080 si le graphe est là.

Pour lancer les services manuellement :

```sh
docker compose --profile routing run --rm otp --build --save
docker compose --profile routing up -d otp
python3 -m transit.server
```

Le service web local appelle OTP à `http://127.0.0.1:8080/otp/gtfs/v1`. Si OTP
n’est pas installé ou démarré, l’explorateur et les itinéraires Transitous en
transports restent disponibles, mais les itinéraires vélo + transports renvoient
un message explicite. Un serveur OTP déjà lancé peut être configuré avec
`TRAVERSE_OTP_URL`.

La vue de proximité utilise la position sur demande. Les observations à bord
sont visibles aux clients de la même instance (serveur à un processus).
La position partagée est arrondie à trois décimales. Le serveur ne conserve
que le point courant en mémoire pendant deux minutes de validité.
Pour partager depuis un téléphone sur une instance publique, servir en HTTPS.
