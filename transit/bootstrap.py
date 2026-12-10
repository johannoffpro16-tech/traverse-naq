"""Create the regional data snapshot on the persistent hosting volume once."""
import os
from pathlib import Path
import subprocess
import tempfile
import urllib.request

from .gtfs import DEFAULT_URL, ROOT
from .rail import SOURCE as RAIL_SOURCE

SNCF_URL = 'https://eu.ftp.opendatasoft.com/sncf/plandata/Export_OpenData_SNCF_GTFS_NewTripId.zip'


def has_schedules(database):
    if not database.is_file():
        return False
    try:
        import sqlite3
        with sqlite3.connect(database) as db:
            row = db.execute("SELECT value FROM metadata WHERE key='schedules'").fetchone()
            return bool(row and row[0] == 'true')
    except sqlite3.Error:
        return False


def main():
    database = Path(os.environ.get('TRAVERSE_DB', '/var/data/region.sqlite'))
    aliases = Path(os.environ.get('TRAVERSE_ALIASES', database.parent / 'aliases.json'))
    database.parent.mkdir(parents=True, exist_ok=True)
    aliases.parent.mkdir(parents=True, exist_ok=True)

    if not has_schedules(database):
        print('Initialisation des horaires régionaux…', flush=True)
        subprocess.run([
            'python', '-m', 'transit.gtfs', '--schedules',
            '--database', str(database), '--url', DEFAULT_URL,
        ], cwd=ROOT, check=True)

        print('Ajout des horaires SNCF…', flush=True)
        with tempfile.TemporaryDirectory(prefix='traverse-bootstrap-') as tmp:
            archive = Path(tmp) / 'sncf-gtfs.zip'
            request = urllib.request.Request(SNCF_URL, headers={'User-Agent': 'Traverse/1.0 (regional journey planner)'})
            with urllib.request.urlopen(request, timeout=120) as response, archive.open('wb') as output:
                for block in iter(lambda: response.read(1024 * 1024), b''):
                    output.write(block)
            subprocess.run(['python', '-m', 'transit.rail', str(archive), str(database)], cwd=ROOT, check=True)

    if not aliases.is_file():
        print('Construction des correspondances temps réel…', flush=True)
        subprocess.run([
            'python', '-m', 'transit.aliases', '--database', str(database), '--output', str(aliases),
        ], cwd=ROOT, check=True)

    print('Données Traverse prêtes sur le volume persistant.', flush=True)


if __name__ == '__main__':
    main()
