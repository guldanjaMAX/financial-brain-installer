import { normalizeLedgerText as norm, reversalForm } from './money-analysis.js';
import { shiftDay } from './money-query-budget.js';

const day=r=>Date.parse(r.posted_on+'T00:00:00Z')/86400000;
const key=(...values)=>JSON.stringify(values);
const account=r=>r.account_identity || r.account_slug;
const month=r=>Number(r.posted_on.slice(0,4))*12+Number(r.posted_on.slice(5,7));
const monthDays=r=>new Date(Date.UTC(Number(r.posted_on.slice(0,4)),Number(r.posted_on.slice(5,7)),0)).getUTCDate();

// Three consecutive, single-charge months with the same account, party,
// category, purpose and calendar cadence support ordinary monthly recurrence.
// A month label alone, or an extra observation in any month, proves nothing.
function monthlyCadence(rows) {
  if(rows.length<3 || !account(rows[0]) || !rows[0].category ||
    rows.some(r=>r.category_basis_state!=='confirmed' || r.amount_minor!==rows[0].amount_minor ||
      r.category!==rows[0].category || norm(r.description)!==norm(rows[0].description)))return false;
  const ordered=[...rows].sort((a,b)=>day(a)-day(b));
  if(ordered.some((r,i)=>i && month(r)!==month(ordered[i-1])+1))return false;
  const scheduled=Math.max(...ordered.map(r=>Number(r.posted_on.slice(8,10))));
  return ordered.every(r=>Number(r.posted_on.slice(8,10))===Math.min(scheduled,monthDays(r)));
}

// Pay, rent and bills in a live feed repeat on a weekly, half-monthly or
// monthly beat. The feed's categories are never owner-confirmed, so the rule
// above cannot see them. A copy follows its original by days and breaks the
// beat; three postings with their own bank ids are needed to show one.
// The 15th and the 28th lie 11 to 20 days apart once weekends move them.
const beats=[[1,1],[5,9],[11,20],[26,36]],longestBeat=36;
const seriesKey=r=>r.provenance==='feed' && r.external_id && norm(r.payee) ? key(r.tenant_id,account(r),r.currency,r.direction,r.amount_minor,norm(r.payee)) : null;
function steadyPairs(history) {
  const series=new Map(),steady=new Set();
  for(const r of history){const k=seriesKey(r);if(k){const list=series.get(k)||[];list.push(r);series.set(k,list);}}
  for(const list of series.values()) {
    // Dates can move when a bank restates a payment. The optional history
    // scan must not turn one bank id into two independent observations.
    if (new Set(list.map(row => row.external_id)).size !== list.length) continue;
    list.sort((a,b)=>day(a)-day(b) || a.id-b.id);
    // A copy may stand between two payments of the beat, so the third posting
    // is looked for by its day and need not be the next one in the list.
    const on=new Set(list.map(day)),third=(from,step,[least,most])=>{for(let n=least;n<=most;n++)if(on.has(from+step*n))return true;return false;};
    for(let i=1;i<list.length;i++) {
      const a=list[i-1],b=list[i],gap=day(b)-day(a),beat=beats.find(([least,most])=>gap>=least && gap<=most);
      if(beat && (third(day(a),-1,beat) || third(day(b),1,beat)))steady.add(key(a.id,b.id));
    }
  }
  return steady;
}

// One month read by itself holds one or two payments of a monthly bill, too few
// to show its beat. Look up the same payment around the days that were read.
// These rows are evidence for this rule only: no figure, date or count uses them.
export async function readRepeatEvidence(rows, window, scopeSql, read) {
  const wanted=new Map();
  for(const group of moneyOverlapGroups(rows))for(const r of group) {
    const k=seriesKey(r);
    if(k && group.some(o=>seriesKey(o)===k && Math.abs(day(o)-day(r))>3))wanted.set(key(r.tenant_id,r.account_slug,r.direction,r.currency,r.amount_minor),r);
  }
  if(!wanted.size)return [];
  const found=await read(`SELECT t.id,t.tenant_id,t.account_slug,t.posted_on,t.direction,t.currency,t.amount_minor,t.payee,t.provenance,t.external_id
    FROM main.fin_transactions t WHERE t.tenant_id IN (SELECT json_extract(value,'$[0]') FROM json_each(?1))
      AND t.posted_on BETWEEN ?2 AND ?3 AND t.posted_on NOT BETWEEN ?4 AND ?5 AND t.pending=0 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
      AND t.provenance='feed' AND t.external_id IS NOT NULL AND ${scopeSql}
      AND (t.tenant_id,t.account_slug,t.direction,t.currency,t.amount_minor) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),
        json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]') FROM json_each(?1)) LIMIT 5001`,
    ['['+[...wanted.keys()].join(',')+']',shiftDay(window.scanFrom,-longestBeat),shiftDay(window.scanThrough,longestBeat),window.scanFrom,window.scanThrough]);
  // An omitted observation might reuse a bank id. Only a complete read can clear the warning.
  if(found.length>5000)return [];
  const known=new Map([...wanted.values()].map(r=>[key(r.tenant_id,r.account_slug),r.account_identity]));
  return found.map(r=>({...r,account_identity:known.get(key(r.tenant_id,r.account_slug))}));
}
// What was read, with the evidence above: every row that can show a beat.
export const repeatHistory=snapshot=>[...(snapshot?.historyRows||snapshot?.rows||[]),...(snapshot?.seriesRows||[])];

// Distinct lines of one file or different purchases on one feed are separate.
// A second bank id and date alone do not settle a possible copy: require
// evidence of a regular series before clearing identical bank descriptions.
const listEntry=r=>{
  const link=['plaid','simplefin'].includes(r.source_provider) && r.external_id;
  if(!link && !(r.provenance==='extracted' && r.source_doc_uid))return null;
  return {list:key(r.tenant_id,r.account_slug,link?r.source_provider:'file',link?r.source_feed:r.source_doc_uid),
    evidence:link?key(norm(r.description),norm(r.payee)):null,
    id:r.external_id||r.id,line:key(r.posted_on,norm(r.description),norm(r.payee))};
};
const twoPayments=(a,b)=>a.id!==b.id && a.line!==b.line && (a.evidence===null || a.evidence!==b.evidence);

// Match the full read history BEFORE selecting affected answer rows. Source
// formats, account records, a calendar boundary and transaction IDs from
// different lists do not establish separate cash movements. This nominates
// risk; it never drops rows.
export function moneyOverlapGroups(rows, selectedIds=null, history=rows) {
  const parents=rows.map((_,i)=>i),buckets=new Map(),cadences=new Map();
  const entries=rows.map(listEntry),held=entries.map(e=>new Map(e?[[e.list,e]]:[]));
  const find=i=>{while(parents[i]!==i){parents[i]=parents[parents[i]];i=parents[i];}return i;};
  // A row of no list, or of another list, must not chain two payments of one.
  const separate=(a,b)=>{
    const x=held[find(a)],y=held[find(b)];
    // Once a file line has its match, it cannot join a second posting of that feed.
    return x!==y && [...x].some(([list,e])=>y.has(list) && (twoPayments(e,y.get(list)) ||
      (x.size>1 || y.size>1) && e.id!==y.get(list).id && e.line!==y.get(list).line));
  };
  const join=(a,b)=>{const x=find(a),y=find(b);if(x===y)return;parents[y]=x;for(const [list,e] of held[y])if(!held[x].has(list))held[x].set(list,e);};
  const add=(k,i)=>{const values=buckets.get(k)||[];values.push(i);buckets.set(k,values);};
  // A reused number and a repeated line come first: they join rows of one list.
  for(const [i,r] of rows.entries()) {
    if(r.external_id)add(key('source',r.tenant_id,account(r),r.currency,r.direction,r.external_id),i);
    if(entries[i])add(key('line',entries[i].list,entries[i].line,r.currency,r.direction,r.amount_minor),i);
  }
  for(const [i,r] of rows.entries()) {
    add(key('date',r.tenant_id,r.posted_on,r.currency,r.direction,r.amount_minor),i);
    if(/^\d{4}$/.test(r.account||''))add(key('mask',r.tenant_id,r.account,r.currency,r.direction,r.amount_minor),i);
    if(norm(r.payee)) {
      add(key('party',r.tenant_id,r.currency,r.direction,r.amount_minor,norm(r.payee)),i);
      const k=key(r.tenant_id,account(r),r.currency,r.direction,norm(r.payee)),group=cadences.get(k)||[];
      group.push(r);cadences.set(k,group);
    }
  }
  const recurring=new Set([...cadences.values()].filter(monthlyCadence).flat()),steady=steadyPairs(history);
  for(const [k,indices] of buckets) {
    const kind=JSON.parse(k)[0],ordered=indices.sort((a,b)=>day(rows[a])-day(rows[b]) || a-b);
    const passedBy=new Map();
    for(let i=1;i<ordered.length;i++) {
      const b=ordered[i],list=entries[b]?.list;
      if(list && !passedBy.has(list))passedBy.set(list,Array(ordered.length));
      const passed=passedBy.get(list) || [];
      for(let j=i-1;;j--) {
        while(passed[j]!==undefined)j=passed[j]=passed[passed[j]] ?? passed[j];
        if(j<0)break;
        const a=ordered[j],gap=day(rows[b])-day(rows[a]);
        if(kind==='mask' && gap>3 || kind==='party' && gap>31)break;
        // A daily series can also be adjacent in the mask bucket. Require the same
        // feed and two different ids, never exempt a mirror on another account.
        if(gap===1 && (kind==='party'||kind==='mask') && entries[a] && entries[a].list===entries[b]?.list &&
          entries[a].id!==entries[b].id && steady.has(key(rows[a].id,rows[b].id)))break;
        // Recurrence evidence never exempts same-day observations, same-mask
        // mirrors or reused provider IDs. It applies to its own recorded account.
        if(kind==='party' && gap>3 && (steady.has(key(rows[a].id,rows[b].id)) ||
          account(rows[a])===account(rows[b]) && recurring.has(rows[a]) && recurring.has(rows[b])))break;
        if(!separate(a,b)){join(a,b);break;}
        // The row before may still be a copy. A row whose group already holds a
        // payment of this list is passed over by every later row of the list.
        if(held[find(a)].has(list))passed[j]=j-1;
      }
    }
  }
  const components=new Map();
  for(const [i,r] of rows.entries()){const k=find(i),group=components.get(k)||[];group.push(r);components.set(k,group);}
  return [...components.values()].filter(g=>g.length>1 && (!selectedIds || g.some(r=>selectedIds.has(r.id))))
    .map(g=>g.sort((a,b)=>day(a)-day(b) || a.id-b.id));
}

// An outside partner can make any selected copy the repeated one. Bound the
// impact to the selected dollars and price each connected component once.
export function moneyOverlapMinor(group, selectedIds) {
  const amounts=group.map(r=>BigInt(r.amount_minor)),total=amounts.reduce((n,v)=>n+v,0n);
  const extra=total-amounts.reduce((n,v)=>v>n?v:n,0n);
  const selected=group.filter(r=>selectedIds.has(r.id)).reduce((n,r)=>n+BigInt(r.amount_minor),0n);
  return selected<extra?selected:extra;
}

// Closed return grammar nominates an opposite-direction original over the
// existing six-day matching window. Scope is applied after this full-history
// lookup, so neither side of a month/year boundary can hide its partner.
export function moneyReversalPartners(rows) {
  const groups=new Map(),pairs=[];
  for(const r of rows){const k=key(r.tenant_id,r.currency,r.amount_minor),g=groups.get(k)||[];g.push(r);groups.set(k,g);}
  for(const group of groups.values()) {
    const ordered=[...group].sort((a,b)=>day(a)-day(b) || a.id-b.id);
    for(let i=0;i<ordered.length;i++) {
      const reversal=ordered[i];
      if(!reversalForm(reversal,['card','loan','line_of_credit'].includes(reversal.account_kind)))continue;
      for(let j=i-1;j>=0 && day(reversal)-day(ordered[j])<=6;j--) {
        const original=ordered[j];
        if(original.direction===reversal.direction || reversalForm(original,['card','loan','line_of_credit'].includes(original.account_kind)))continue;
        if(account(original)!==account(reversal) && (!norm(original.payee) || norm(original.payee)!==norm(reversal.payee)))continue;
        pairs.push({original,reversal});
      }
    }
  }
  return pairs;
}
