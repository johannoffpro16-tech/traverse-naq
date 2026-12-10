"""Import TC-Infos fleet records from its network fleet pages.

The source is fetched server-side and cached; the browser only receives the
matched vehicle record needed for an inline vehicle card.
"""
from html.parser import HTMLParser
import json
import re
import time
import threading
import unicodedata
from urllib.parse import urljoin, urlparse
from pathlib import Path


def key(value):
    value=unicodedata.normalize('NFKD',str(value or '')).encode('ascii','ignore').decode().upper()
    return re.sub(r'[^A-Z0-9]','',value)


def match_keys(value):
    value=key(value)
    if not value:return set()
    variants={value}
    if value.isdigit():variants.add(value.lstrip('0') or '0')
    return variants


class FleetPageParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.depth=0;self.row=None;self.cell=None;self.rows=[];self.page_links=set()

    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if tag=='table':self.depth+=1
        elif tag=='tr' and self.depth and self.row is None:self.row=[]
        elif tag in ('td','th') and self.row is not None and self.cell is None:self.cell={'text':[],'links':[]}
        elif tag=='a':
            href=attrs.get('href','')
            if re.search(r'/parc-[^/]+/page\d*(?:[/?#]|$)',href):self.page_links.add(href)
            if self.cell is not None and '/vehicule/' in href:self.cell['links'].append(href)

    def handle_data(self,data):
        if self.cell is not None:self.cell['text'].append(data)

    def handle_endtag(self,tag):
        if tag in ('td','th') and self.cell is not None and self.row is not None:
            self.row.append({'text':' '.join(' '.join(self.cell['text']).split()),'links':self.cell['links']})
            self.cell=None
        elif tag=='tr' and self.row is not None:
            self.rows.append(self.row);self.row=None;self.cell=None
        elif tag=='table' and self.depth:self.depth-=1


class VehiclePageParser(HTMLParser):
    """Collect the label/value rows from an individual TC-Infos vehicle page."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.depth=0;self.row=None;self.cell=None;self.rows=[];self.heading=None;self.section=''
        self.headings=[];self.history={}

    def handle_starttag(self,tag,attrs):
        if tag=='table':self.depth+=1
        elif tag in ('h2','h3','h4'):
            self.heading={'tag':tag,'text':[]}
        elif tag=='tr' and self.depth and self.row is None:self.row=[]
        elif tag in ('td','th') and self.row is not None and self.cell is None:self.cell=[]

    def handle_data(self,data):
        if self.cell is not None:self.cell.append(data)
        if self.heading is not None:self.heading['text'].append(data)
        elif not self.depth and key(self.section) in ('AFFECTATIONS','EXPLOITANTS','DEPOTS','NUMEROSDEPARC','IMMATRICULATIONS','DERNIEREMISEAJOUR'):
            self.history.setdefault(self.section,[]).append(data)

    def handle_endtag(self,tag):
        if tag in ('td','th') and self.cell is not None and self.row is not None:
            self.row.append(' '.join(' '.join(self.cell).split()));self.cell=None
        elif tag=='tr' and self.row is not None:
            self.rows.append((self.section,self.row))
            self.row=None;self.cell=None
        elif tag in ('h2','h3','h4') and self.heading is not None:
            value=' '.join(' '.join(self.heading['text']).split())
            if value:self.headings.append(value);self.section=value
            self.heading=None
        elif tag=='table' and self.depth:self.depth-=1


def parse_vehicle_page(html):
    parser=VehiclePageParser();parser.feed(html)
    fields={}
    for heading,row in parser.rows:
        if len(row)<2:continue
        label=row[0].strip().rstrip(':')
        value=' · '.join(part for part in row[1:] if part)
        if label and value:
            fields.setdefault(label,[]).append(value)
    history={label:' '.join(' '.join(parts).split()) for label,parts in parser.history.items()}
    history={label:value for label,value in history.items() if value}
    return {'details':{label:' · '.join(values) for label,values in fields.items()},'history':history,'sections':parser.headings}


def parse_fleet(html,page_url):
    parser=FleetPageParser();parser.feed(html)
    rows=parser.rows
    header_index=None;columns={}
    for i,row in enumerate(rows):
        names=[key(cell['text']) for cell in row]
        if 'CONSTRUCTEUR' in names and 'MODELE' in names:
            header_index=i;columns={name:index for index,name in enumerate(names)};break
    if header_index is None:return [],parser.page_links
    def col(*needles):
        for name,index in columns.items():
            if any(needle in name for needle in needles):return index
        return None
    indexes={
        'number':next((index for name,index in columns.items() if name in ('N','NO','NUMERO','NUMEROPARC')),None),
        'manufacturer':col('CONSTRUCTEUR'), 'model':col('MODELE'),
        'registration':col('IMMATRIC'), 'first_registered':col('MISEENCIRCULATION'),
        'network_arrival':col('ARRIVEESUR'), 'operator':col('EXPLOITANT'), 'depot':col('DEPOT')
    }
    result=[]
    for row in rows[header_index+1:]:
        if len(row)<len(columns):continue
        record={name:(row[index]['text'] if index is not None and index<len(row) else '') for name,index in indexes.items()}
        if not record['manufacturer'] or not record['model']:continue
        vehicle_href=next((href for cell in row for href in cell['links']),None)
        match=re.search(r'/vehicule/(\d+)',vehicle_href or '')
        record['tc_infos_id']=match.group(1) if match else None
        record['source_url']=urljoin(page_url,vehicle_href) if vehicle_href else page_url
        result.append(record)
        if len(result)>=1500:break
    return result,parser.page_links


class TCInfos:
    def __init__(self,path,transport,ttl=21600):
        self.path=Path(path);self.transport=transport;self.ttl=ttl
        data=json.loads(self.path.read_text(encoding='utf-8'))
        self.networks=data.get('networks',{})
        self.cache={};self.detail_cache={};self.locks={network:threading.Lock() for network in self.networks}

    def fleet(self,network):
        config=self.networks.get(network)
        if not config:return []
        with self.locks[network]:
            cached=self.cache.get(network)
            if cached and time.monotonic()-cached[0]<self.ttl:return cached[1]
            page_id=int(config['page_id'])
            configured_pages=config.get('pages_by_mode') or {'default':{'path':'parc-bus-cars','vehicle_type':None}}
            pages=[('https://tc-infos.fr/reseau/{}/{}'.format(page_id,page['path'].strip('/')),page.get('vehicle_type')) for page in configured_pages.values()]
            records_by_id={};seen=set()
            while pages and len(seen)<12:
                url,vehicle_type=pages.pop(0)
                if url in seen:continue
                parsed=urlparse(url)
                if parsed.scheme!='https' or parsed.netloc not in ('tc-infos.fr','www.tc-infos.fr'):continue
                seen.add(url)
                body=self.transport.get(url,ttl=self.ttl,limit=6*1024*1024,bucket='tc-infos:{}:{}'.format(network,len(seen)),interval=0)
                found,links=parse_fleet(body.decode('utf-8','replace'),url)
                for record in found:
                    if vehicle_type:record['vehicle_type']=vehicle_type
                    identity=record.get('tc_infos_id') or '|'.join(key(record.get(field,'')) for field in ('number','registration','manufacturer','model'))
                    if identity:records_by_id.setdefault(identity,record)
                for href in sorted(links):
                    link=urljoin(url,href)
                    if link not in seen and all(existing[0]!=link for existing in pages):pages.append((link,vehicle_type))
            records=list(records_by_id.values())
            self.cache[network]=(time.monotonic(),records)
            return records

    def lookup(self,network,vehicle_label='',vehicle_id='',registration='',mode=None):
        records=self.fleet(network)
        candidates=[]
        config=self.networks.get(network,{})
        mode_page=config.get('pages_by_mode',{}).get(str(mode)) if mode is not None else None
        if mode_page:
            records=[record for record in records if record.get('vehicle_type')==mode_page.get('vehicle_type')]
        values=[vehicle_label,registration]
        # Feed IDs are often opaque identifiers. Use them only for a source
        # explicitly known to encode the fleet number.
        if config.get('vehicle_id_matches_fleet_number'):
            values.insert(1,str(vehicle_id or '').rsplit(':',1)[-1])
        for value in values:
            for token in match_keys(value):
                if token not in candidates:candidates.append(token)
        if not candidates:return None
        matches=[]
        for record in records:
            numbers=set().union(*(match_keys(part) for part in re.split(r'[/,;|]',record.get('number',''))))
            reg=match_keys(record.get('registration'))
            if any(candidate in numbers or candidate in reg for candidate in candidates):matches.append(record)
        if len(matches)!=1:return None
        record=matches[0]
        url=record.get('source_url','')
        parsed=urlparse(url)
        if parsed.scheme=='https' and parsed.netloc in ('tc-infos.fr','www.tc-infos.fr') and re.fullmatch(r'/vehicule/\d+',parsed.path):
            cached=self.detail_cache.get(url)
            if cached and time.monotonic()-cached[0]<self.ttl:
                record.update(cached[1])
            else:
                try:
                    body=self.transport.get(url,ttl=self.ttl,limit=2*1024*1024,bucket='tc-infos:vehicle:'+url.rsplit('/',1)[-1],interval=0)
                    detail=parse_vehicle_page(body.decode('utf-8','replace'))
                    record.update(detail)
                    self.detail_cache[url]=(time.monotonic(),detail)
                except Exception:
                    # The fleet-list data remains useful when the detailed page
                    # is temporarily unavailable.
                    pass
        return record
