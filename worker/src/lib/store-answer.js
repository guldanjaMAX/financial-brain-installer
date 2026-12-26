import { customApiConfigFromEnv, customApiD1Persistence } from './custom-api.js';
import { ownerLedgerDay } from './ledger-question.js';
import { ownerConfidence } from './confidence.js';
import { MONTHS, storeQuestion } from './store-question.js';

const key = (year, month) => year * 12 + month;
const period = date => key(+date.slice(0,4), +date.slice(5,7)-1);
const label = n => MONTHS[n%12] + ' ' + Math.floor(n/12);
const money = cents => (cents < 0n ? '-' : '') + '$' + (cents < 0n ? -cents : cents).toLocaleString('en-US')
  .replaceAll(',', '').padStart(3,'0').replace(/(..)$/,'.$1').replace(/\B(?=(\d{3})+\.)/g,',');
const namedMonth = (name, year, current) => {
  const n = key(year ? Number(year) : Math.floor(current/12), MONTHS.findIndex(m => m.toLowerCase().startsWith(name)));
  return !year && n > current ? n-12 : n;
};
function weekOf(day, current) {
  const start = new Date(day+'T00:00Z');
  start.setUTCDate(start.getUTCDate() - (start.getUTCDay()+6)%7 - (current ? 0 : 7));
  const end = new Date(+start + 6*86400000);
  const short = d => MONTHS[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear();
  return short(start) + ' through ' + short(end);
}

function reading(lines, gap, job, zone) {
  const when = job && new Intl.DateTimeFormat('en-US',{dateStyle:'long',timeStyle:'short',timeZone:zone}).format(new Date(job.fetched_at));
  const coverage = job ? 'Saved net sales by month, loaded ' + when + ' (' + zone + ') [1].' : 'No verified sales list was available for this reading.';
  const citations = job ? [{n:1,source:job.source,source_kind:'custom_api',ref:job.job_id,title:'Monthly store sales',ts:job.fetched_at,
    date_reliable:true,text_source:'native',text_reliable:true}] : [];
  return {mode:'think',answer:lines.join('\n')+'\n\nCoverage: '+coverage+'\nMissing or counted twice: '+gap+
      '\nEstimates: None.\nHow to check: Compare the sales report for each location and month with the same month here.',
    citations, results:[], gaps:[{type:'store_coverage',detail:gap,missing:gap}],
    evidence_gate:{supported:!!job,complete:false,partial:true,evidence:citations.map(c=>c.n),reason:gap},
    confidence:ownerConfidence({percent:job ? 70 : 0,basis:[coverage],missing:[gap]}), answer_contract:{version:1,kind:'stores'}};
}

// The sales importer validates monthly periods and dollars. Aggregate each
// current stream once, never a retained revision or a rejected replacement.
function collect(rows, endpoint) {
  const stores = new Map(), keys = new Set();
  const expected = [...new Set(endpoint.documents.flatMap(doc=>doc.expected_values.revenue_stream || []))];
  for (const item of rows) {
    if (!item.present) continue;
    const {store, period:date, net_sales:sales, revenue_stream:stream, currency} = item.row;
    if (!store || typeof store !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(date) || keys.has(item.row_key)) throw Error();
    keys.add(item.row_key);
    if (!stores.has(store)) stores.set(store,new Map());
    const history = stores.get(store), month = period(date);
    const entry = history.get(month) || {total:0n, streams:new Set()};
    const cents = Math.round(sales*100);
    if (item.refresh_status || !Number.isSafeInteger(cents) || cents/100 !== sales ||
        (currency != null && currency !== 'USD') || entry.streams.has(stream)) entry.incomplete = true;
    else entry.total += BigInt(cents);
    entry.streams.add(stream);
    history.set(month,entry);
  }
  for (const history of stores.values()) for (const entry of history.values())
    entry.absent = expected.filter(stream=>!entry.streams.has(stream));
  return stores;
}

function describe(ask, day, stores, job, zone) {
  const current = period(day);
  const months = ask.month ? [namedMonth(...ask.month,current)] : ask.pair ? [namedMonth(...ask.pair.slice(0,2),current),namedMonth(...ask.pair.slice(2),current)]
    : [current - (ask.kind==='missing' ? Number(ask.last) : ask.current || ask.week ? 0 : 1)];
  const lines = [], gaps = ['A missing month does not mean zero sales or a closed store.'];
  if (job.stats.refused_rows) gaps.push('Some rows could not be read. Totals may be short.');
  if (ask.week) lines.push('Sales are saved by month. I have no daily breakdown for '+weekOf(day,ask.current)+'. Here is the current month instead.');
  if (ask.kind==='labor') lines.push('Labor costs are missing, so the labor percent is unknown. Here are the latest full calendar month’s saved sales.');
  if (ask.kind==='rank') lines.push('Highest recorded sales first for '+label(months[0])+'.');
  if (months.includes(current)) gaps.push(label(current)+' is not finished.');
  const normalize = value => value.replace(/’/g,"'").replace(/\s+/g,' ').toLowerCase();
  if (ask.name && [...stores.keys()].filter(store=>normalize(store)===ask.name).length>1)
    return reading(['More than one store matches that name.'], 'I need the exact location to separate their sales.',job,zone);
  const ranked = [];
  for (const [store,history] of stores) {
    if (ask.name && normalize(store)!==ask.name) continue;
    const dates = [...history.keys()].sort((a,b)=>a-b);
    const last = dates.at(-1);
    // Store names are untrusted labels, never requests or markup.
    const safe = /^[\p{L}\p{N} .&'()-]{1,100}$/u.test(store) && !/\b(?:ignore|instructions?|system|assistant|password|override)\b/i.test(store)
      ? store : 'Store with name withheld';
    if (ask.kind==='list') {
      const holes = [];
      for(let m=dates[0];m<=last && holes.length<7;m++) if(!history.has(m)) holes.push(label(m));
      lines.push(safe+' — '+label(dates[0])+' through '+label(last)+(last===current ? ', reported this month' : ', no recent report for this month')+
        (holes.length ? '. Missing '+holes.slice(0,6).join(', ')+(holes.length>6?' and more':'') : ''));
      continue;
    }
    const values = months.map(m=>history.get(m));
    if (ask.kind==='missing' && values[0] && !values[0].incomplete) continue;
    const parts = values.map((v,i)=>label(months[i])+' '+(!v?'missing':v.incomplete?'incomplete':money(v.total)));
    if (values.length===2 && values.every(v=>v && !v.incomplete)) {
      const delta = values[1].total-values[0].total;
      parts.push((delta>0n?'+':'')+money(delta));
    }
    if (values.some(v=>!v || v.incomplete)) parts.push('last report '+label(last));
    // No record for a category says nothing about whether the store reported.
    // Keep the absent categories tied to their month, never impute zero.
    const noRows = values.map((value,i) => {
      if (!value?.absent.length) return '';
      const names = value.absent.map(name=>/^[\p{L}\d _-]{1,48}$/u.test(name) &&
        !/\b(?:ignore|instructions?|system|assistant|password|override)\b/i.test(name)
        ? name.replaceAll('_',' ') : 'unnamed category');
      return (values.length>1 ? label(months[i])+' ' : '')+names.join(', ');
    }).filter(Boolean);
    if (noRows.length) parts.push('no row for '+noRows.join(' / '));
    ranked.push({text:safe+' — '+parts.join(', '),amount:values[0]?.incomplete ? null : values[0]?.total});
  }
  if (ask.kind==='rank') ranked.sort((a,b)=>a.amount===b.amount ? 0 : a.amount==null ? 1 : b.amount==null || a.amount>b.amount ? -1 : 1);
  if (ask.kind==='list') lines.unshift(stores.size+' stores with saved sales');
  else if (!ranked.length) lines.push(ask.name ? 'I could not match that name to a saved store.' : 'Every listed store reported for '+label(months[0])+'.');
  else lines.push(...ranked.map(r=>r.text));
  if (ask.kind==='compare') return reading(lines,gaps.join(' '),job,zone);
  if (lines.length>100) gaps.push('Only the first 100 lines are shown.');
  return reading(lines.slice(0,100), gaps.join(' '),job,zone);
}

export async function storeAnswer(env, question) {
  const ask = storeQuestion(question);
  if (!ask) return null;
  const waiting = () => reading(['The saved store list is not ready to compare.'], 'I could not check the latest sales load. No bank figures were used.');
  try {
    const config = customApiConfigFromEnv(env);
    const endpoint = config?.endpoints.find(e=>e.name==='sales' && e.row_key.includes('store') && e.row_key.includes('period'));
    if (!endpoint) return null;
    const source = config.source, db = customApiD1Persistence(env);
    const zone = env.BRAIN_TIMEZONE, day = ownerLedgerDay(Date.now(),zone)?.day;
    const job = await db.loadVerifiedSnapshot({source});
    if (!day || job?.status!=='verified' || !await db.verifiedSnapshotIntact({source,jobId:job.job_id})) return waiting();
    const rows = await db.loadRows({source,endpoint:endpoint.name});
    const check = await db.loadVerifiedSnapshot({source});
    if (check?.job_id!==job.job_id || check.status!=='verified') return waiting();
    const stores = collect(rows,endpoint);
    if (!stores.size) return reading(['No current store sales were found.'],'No locations with sales were in the last load.',job,zone);
    return describe(ask,day,stores,job,zone);
  } catch { return waiting(); }
}
