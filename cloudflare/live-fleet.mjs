import tc from '../config/tc-infos.json' with { type: 'json' }
import { bytes, memo } from './live-fetch.mjs'

const origin='https://tc-infos.fr'
const hours=21600
const compact=s=>String(s||'').replace(/\s+/gu,' ').trim()
const key=s=>compact(s).normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]/g,'')
function tokens(s) {
  const clean=key(s)
  if (!clean) return []
  return /^\d+$/.test(clean) ? [clean,clean.replace(/^0+(?=\d)/,'')] : [clean]
}
function link(href, base) {
  if(!href)return null
  let url
  try {url=new URL(href,base)} catch {return null}
  return url.origin===origin && !url.search && !url.hash && !url.username && !url.password ? url : null
}
const historyFields=new Set(['AFFECTATIONS','EXPLOITANTS','DEPOTS','NUMEROSDEPARC','IMMATRICULATIONS','DERNIEREMISEAJOUR'])
async function parse(url) {
  const body=await bytes(url,hours,6*1024*1024,{redirect:'manual'})
  const rows=[],links=new Set(),sections=[],history=Object.create(null)
  let row,cell,heading,section='',depth=0
  const writer=new HTMLRewriter()
  writer.on('table',{element(e){depth++;e.onEndTag(()=>{depth--})}})
  writer.on('table tr',{element(e){
    row=[]
    e.onEndTag(()=>{if(row)rows.push(row);row=null})
  }})
  for(const name of ['td','th']){
    writer.on('table tr '+name,{element(e){
      if(!row)return
      cell={text:'',url:null}
      e.onEndTag(()=>{if(cell && row){cell.text=compact(cell.text);row.push(cell)}cell=null})
    }})
  }
  for(const name of ['h2','h3','h4']){
    writer.on(name,{element(e){
      heading=''
      e.onEndTag(()=>{section=compact(heading);if(section)sections.push(section);heading=null})
    }})
  }
  writer.on('a[href]',{element(e){
    const u=link(e.getAttribute('href'),url)
    if(!u)return
    if(cell && /^\/vehicule\/\d+\/?$/.test(u.pathname))cell.url=u.href
    if(/\/parc-[^/]+\/page\d*\/?$/.test(u.pathname))links.add(u.href)
  }})
  writer.on('html',{text(chunk){
    if(cell)cell.text+=chunk.text
    if(heading!=null)heading+=chunk.text
    else if(!depth && historyFields.has(key(section)))history[section]=(history[section]||'')+chunk.text
  }})
  // Consume the rewritten stream incrementally, avoiding a second HTML copy.
  await writer.transform(new Response(body)).body.pipeTo(new WritableStream())
  return {rows,links,sections,history}
}
function records(rows) {
  const index=rows.findIndex(row=>row.some(cell=>key(cell.text)==='CONSTRUCTEUR') && row.some(cell=>key(cell.text)==='MODELE'))
  if(index<0)return []
  const headers=rows[index].map(cell=>key(cell.text))
  const columns = {
    number: headers.findIndex(name=>['N','NO','NUMERO','NUMEROPARC'].includes(name)),
    manufacturer:headers.indexOf('CONSTRUCTEUR'), model:headers.indexOf('MODELE'),
    registration:headers.findIndex(name=>name.includes('IMMATRIC')), first_registered:headers.findIndex(name=>name.includes('MISEENCIRCULATION')),
    network_arrival:headers.findIndex(name=>name.includes('ARRIVEESUR')),operator:headers.findIndex(name=>name.includes('EXPLOITANT')),depot:headers.findIndex(name=>name.includes('DEPOT')),
  }
  return rows.slice(index+1).flatMap(row=>{
    if(row.length<headers.length)return []
    const fields=Object.fromEntries(Object.entries(columns).map(([field,i])=>[field,row[i]?.text||'']))
    const url=row.find(cell=>cell.url)?.url
    if(!fields.manufacturer || !fields.model || !url)return []
    return [{...fields,source_url:url,tc_infos_id:new URL(url).pathname.split('/').filter(Boolean).at(-1)}]
  })
}
async function fleet(id,path,vehicleType) {
  return memo('tc:'+id+':'+path,hours,async()=>{
    const base=origin+'/reseau/'+id+'/'+path
    const queue=[base],seen=new Set(),rows=new Map()
    for(let i=0;i<queue.length && i<12;i++){
      const page=queue[i]
      seen.add(page)
      const parsed=await parse(page)
      for(const row of records(parsed.rows))rows.set(row.tc_infos_id,{...row,vehicle_type:vehicleType})
      for(const target of parsed.links)if(target.startsWith(base+'/page') && !seen.has(target) && !queue.includes(target))queue.push(target)
    }
    if(queue.some(page=>!seen.has(page)))throw Error('Parc incomplet.')
    return [...rows.values()]
  })
}
export async function vehicleInfo(q) {
  const cfg=tc.networks[q.get('network')]
  if(!cfg)return {status:'unsupported',item:null}
  const values=[q.get('label'),q.get('registration')]
  if(cfg.vehicle_id_matches_fleet_number)values.push(q.get('vehicle')?.split(':').at(-1))
  const candidates=new Set(values.flatMap(tokens))
  if(!candidates.size)return {status:'not_found',item:null}
  try {
    const pages=cfg.pages_by_mode||{'3':{path:'parc-bus-cars'}}
    const byMode=pages[q.get('mode')]
    const batches=await Promise.all((byMode ? [byMode] : Object.values(pages)).map(page=>fleet(cfg.page_id,page.path,page.vehicle_type)))
    const matches=new Map()
    for(const row of batches.flat()) {
      if([...row.number.split(/[/,;|]/).flatMap(tokens),...tokens(row.registration)].some(id=>candidates.has(id)))matches.set(row.tc_infos_id,row)
    }
    if(matches.size!==1)return {status:'not_found',item:null}
    const item={...matches.values().next().value}
    try {
      Object.assign(item,await memo('tc:'+item.source_url,hours,async()=>{
        const {rows,history,sections}=await parse(item.source_url)
        const details=Object.create(null)
        for(const [label,...rest] of rows){
          const field=compact(label?.text).replace(/:$/,'').trim()
          const value=rest.map(c=>c.text).filter(Boolean).join(' · ')
          if(field && value)details[field]=details[field] ? details[field]+' · '+value : value
        }
        return {details,history:Object.fromEntries(Object.entries(history).map(([name,value])=>[name,compact(value)]).filter(([,v])=>v)),sections}
      }))
    }catch{ /* The fleet record is available even when the individual page times out. */ }
    return {status:'ok',item}
  }catch{return {status:'unavailable',item:null,message:'Le parc TC-Infos est momentanément indisponible.'}}
}
