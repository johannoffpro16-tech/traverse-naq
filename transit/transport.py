"""Cache HTTP partagé et réservations de quota, y compris entre workers WSGI."""
import gzip
import hashlib
import json
import logging
import os
from pathlib import Path
import sqlite3
import time
import urllib.error
import urllib.request
import zlib
from contextlib import contextmanager

LOG = logging.getLogger(__name__)


class FetchError(Exception):
    def __init__(self,status,message,retry_after=None):
        super().__init__(message)
        self.status,self.message,self.retry_after=status,message,retry_after


class Transport:
    def __init__(self,path):
        self.path=Path(path)
        self.path.parent.mkdir(parents=True,exist_ok=True)
        with self.db() as db:
            db.executescript('''CREATE TABLE IF NOT EXISTS responses
            (key TEXT PRIMARY KEY, body BLOB, fetched REAL, error TEXT, retry REAL);
            CREATE TABLE IF NOT EXISTS quotas(bucket TEXT PRIMARY KEY,next_at REAL);''')

    @contextmanager
    def db(self):
        db=sqlite3.connect(str(self.path),timeout=10)
        try:
            with db:yield db
        finally:db.close()

    def get(self,url,ttl=20,method='GET',body=None,headers=None,bucket=None,interval=0,limit=16*1024*1024,now=None,identity=None):
        now=time.time() if now is None else now
        headers=dict(headers or {})
        # La clé de cache inclut le contexte des droits sans enregistrer le secret.
        key=hashlib.sha256((method+' '+url+' '+json.dumps(headers,sort_keys=True)).encode()+(identity.encode() if identity else (body or b''))).hexdigest()
        cached=None
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            cached=db.execute('SELECT body,fetched,error,retry FROM responses WHERE key=?',(key,)).fetchone()
            if cached and cached[0] is not None and now-cached[1]<ttl and not cached[2]:
                return bytes(cached[0])
            if cached and cached[2] and now<(cached[3] or 0):
                raise FetchError(cached[2],'Source temporairement indisponible.',int(cached[3]-now)+1)
            quota_key=bucket or 'request:'+key
            row=db.execute('SELECT next_at FROM quotas WHERE bucket=?',(quota_key,)).fetchone()
            if row and row[0]>now:
                # La fraîcheur du contenu sera encore contrôlée par le décodeur.
                if cached and cached[0] is not None and not cached[2]:
                    return bytes(cached[0])
                raise FetchError('rate_limited','Actualisation en attente du quota fournisseur.',int(row[0]-now)+1)
            db.execute('INSERT OR REPLACE INTO quotas VALUES(?,?)',(quota_key,now+max(interval,12)))
        req=urllib.request.Request(url,data=body,headers={'User-Agent':'Traverse/0.2 (open transport data)','Accept-Encoding':'gzip, deflate',**headers},method=method)
        try:
            with urllib.request.urlopen(req,timeout=10) as response:
                data=response.read(limit+1)
                encoding=response.headers.get('Content-Encoding','').lower()
            if len(data)>limit:
                raise FetchError('invalid_response','Réponse trop volumineuse.')
            if encoding in ('gzip','deflate'):
                decoder=zlib.decompressobj(16+zlib.MAX_WBITS if encoding=='gzip' else zlib.MAX_WBITS)
                try:
                    data=decoder.decompress(data,limit+1)
                except zlib.error:
                    if encoding!='deflate':
                        raise
                    data=zlib.decompressobj(-zlib.MAX_WBITS).decompress(data,limit+1)
                if len(data)>limit:
                    raise FetchError('invalid_response','Réponse décompressée trop volumineuse.')
            with self.db() as db:
                db.execute('INSERT OR REPLACE INTO responses VALUES(?,?,?,?,?)',(key,data,now,None,None))
            return data
        except Exception as error:
            if isinstance(error,FetchError):
                status=error.status
            elif isinstance(error,urllib.error.HTTPError):
                status={401:'auth_required',403:'access_denied',429:'rate_limited'}.get(error.code,'unavailable')
            else:
                status='unavailable'
            retry=max(interval,30)
            if isinstance(error,urllib.error.HTTPError):
                try:retry=max(retry,int(error.headers.get('Retry-After','0')))
                except ValueError:pass
            with self.db() as db:
                db.execute('INSERT OR REPLACE INTO responses VALUES(?,?,?,?,?)',(key,None,now,status,now+retry))
                if status=='rate_limited':
                    db.execute('INSERT OR REPLACE INTO quotas VALUES(?,?)',(bucket or 'request:'+key,now+retry))
            LOG.warning('Source HTTP : %s (%s)',status,type(error).__name__)
            raise FetchError(status,'Source temporairement indisponible.',retry) from None
