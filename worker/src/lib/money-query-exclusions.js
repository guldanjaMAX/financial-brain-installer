import { moneyText } from './money-format.js';

// A deposits total holds every credit on every account. Money the owner moved
// and card or loan payments that arrived are in it: name them as parts.
const DEPOSIT_PARTS = { received:"not matched to a payment out of the owner's other accounts within three days",own_transfer:"moved in from the owner's own accounts",
  maybe_transfer:"that may be the owner's own money moved between accounts (payments out of the same size left another account within three days)",
  loan_proceeds:'borrowed money',card_payment:'card payments arriving on a card',loan_payment:'loan payments arriving on a loan',refund:'refunds',other:'other credits' };
export function moneyDepositParts({snapshot,decisions,period,accountSlugs,totals}) {
  const byId=new Map(decisions.map(d=>[d.id,d])),key=r=>JSON.stringify([r.tenant_id,r.side,r.currency]),groups=new Map(),left=new Map();
  // The other half of an unproved move is still an ordinary payment. Until it
  // is settled, the credit is never stated as money from outside. A credit with
  // no other half on record says only that: the other account may not be connected.
  // One payment out explains at most one credit: a repeated price is not a move.
  // Match as many as can be true at once, or a move already used by another
  // credit would leave the owner's own money named as money from outside.
  const dayKey=(r,shift=0)=>JSON.stringify([r.tenant_id,r.currency,r.amount_minor,Date.parse(r.posted_on)/86400000+shift]);
  // So is a payment out already read as the owner's own move that still waits for its other half.
  const waiting=d=>d?.money_kind==='ordinary' || d?.money_kind==='own_transfer' && d.estimate_reason==='unmatched_leg_candidate';
  for(const r of snapshot.rows)if(r.direction==='outflow' && waiting(byId.get(r.id))) {
    const accounts=left.get(dayKey(r))||new Map(),place=accounts.get(r.account_identity)||{open:0,held:new Map()};
    place.open++;accounts.set(r.account_identity,place);left.set(dayKey(r),accounts);
  }
  const creditKey=r=>JSON.stringify([dayKey(r),r.account_identity]),full=new Set();
  const hold=(place,row,n)=>{const held=place.held.get(creditKey(row))||{row,count:0};held.count+=n;place.held.set(creditKey(row),held);};
  const explain=r=>{
    if(full.has(creditKey(r)))return false;
    const seen=new Set(),queue=[{row:r}];
    for(const step of queue)for(const shift of [0,-1,1,-2,2,-3,3])for(const [account,place] of left.get(dayKey(step.row,shift))||[]) {
      if(account===step.row.account_identity || seen.has(place))continue;
      seen.add(place);
      if(!place.open) {for(const held of place.held.values())if(held.count)queue.push({row:held.row,from:place,back:step});continue;}
      place.open--;
      for(let s=step,to=place;s;to=s.from,s=s.back) {hold(to,s.row,1);if(s.from)hold(s.from,s.row,-1);}
      return true;
    }
    full.add(creditKey(r));return false;
  };
  const wanted=r=>r.direction==='inflow' && r.amount_minor>0 && !(accountSlugs && !accountSlugs.includes(r.account_slug)) &&
    r.posted_on>=period.from && r.posted_on<=period.to && byId.get(r.id)?.money_kind==='ordinary' && !['card','loan','line_of_credit'].includes(r.account_kind);
  // A credit the bank itself words as a move comes first, a named sale last.
  const rank=r=>{const d=byId.get(r.id);return /^possible_own_transfer/.test(d.estimate_reason||'') ? 0 : d.classification==='income' ? 2 : 1;};
  const moved=new Set(snapshot.rows.filter(wanted).sort((a,b)=>rank(a)-rank(b)).filter(explain).map(r=>r.id));
  for(const r of snapshot.rows) {
    if(r.direction!=='inflow' || !(r.amount_minor>0) || accountSlugs && !accountSlugs.includes(r.account_slug) ||
        r.posted_on<period.from || r.posted_on>period.to)continue;
    const kind=byId.get(r.id)?.money_kind,parts=groups.get(key(r))||new Map();
    const part=kind==='ordinary' && !['card','loan','line_of_credit'].includes(r.account_kind) ? (moved.has(r.id) ? 'maybe_transfer' : 'received') : DEPOSIT_PARTS[kind] ? kind : 'other';
    parts.set(part,(parts.get(part)||0)+r.amount_minor);groups.set(key(r),parts);
  }
  return totals.map(row=>{
    const parts=groups.get(key(row))||new Map(),said=Object.keys(DEPOSIT_PARTS).filter(part=>parts.has(part));
    // Parts that do not add up to the total explain nothing.
    if([...parts.values()].reduce((sum,minor)=>sum+minor,0)!==row.cents)return null;
    return `${row.side??'unassigned'}: ${moneyText(row.cents,row.currency)} = `+said.map(part=>`${moneyText(parts.get(part),row.currency)} ${DEPOSIT_PARTS[part]}`).join(' + ');
  }).filter(Boolean);
}

// Each movement once, in dollars: whole cents were read out as dollars, and both sides were named.
const MOVED = { own_transfer:'moved between own accounts',loan_proceeds:'of borrowed money',card_payment:'in card payments' };
function movedInDollars(groups,rows) {
  const said=[];
  for(const currency of new Set(groups.map(g=>g.currency)))for(const kind of Object.keys(MOVED)) {
    const sides=groups.filter(g=>g.currency===currency && g.money_kind===kind);
    if(!sides.length)continue;
    // Never hide a different one-sided movement under the larger gross side.
    // Count repeated amounts separately, using all rows before display limits.
    if(sides.length===2) {
      const counts=new Map();
      for(const row of rows)if(row.currency===currency && row.money_kind===kind) {
        const amount=row.amount_minor;
        counts.set(amount,(counts.get(amount)||0)+(row.direction==='inflow'?1:-1));
      }
      const excess=[...counts.values()];
      if(excess.some(n=>n>0) && excess.some(n=>n<0)) {
        const labels=sides.map(g=>moneyText(Number(g.amount),currency));
        if(labels.every(Boolean))said.push(sides.map((g,i)=>labels[i]+(g.direction==='inflow'?' in':' out')).join(', ')+' '+MOVED[kind]);
        continue;
      }
    }
    const text=moneyText(Math.max(...sides.map(g=>Number(g.amount))),currency);
    if(text)said.push(`${text} ${MOVED[kind]}`);
  }
  return said.length ? `Not in income or spending: ${said.join('; ')}.` : null;
}

// The other half of such a movement can be unproved. It is still counted, so
// the line above must not read as if that money had been left out too.
function stillCounted(open) {
  const said=[...open].map(([key,minor])=>{const [direction,currency]=JSON.parse(key),text=moneyText(minor,currency);
    return text && `${text} in ${direction==='inflow'?'income':'spending'}`;}).filter(Boolean);
  return said.length ? ` Still counted, but may be the owner's own move or card payment: ${said.join('; ')}.` : '';
}

// Separate gross movement legs from operating income/spending. Both account
// legs remain auditable; never add them together as one economic payment.
export function moneyMovementExclusions({snapshot,decisions,period,accountSlugs}, limit=20) {
  const byId=new Map(decisions.map(d=>[d.id,d])),groups=new Map(),rows=[],open=new Map();
  for(const r of snapshot.rows) {
    const d=byId.get(r.id);
    if(accountSlugs && !accountSlugs.includes(r.account_slug) ||
        period && (r.posted_on<period.from || r.posted_on>period.to))continue;
    if(d?.money_kind==='ordinary' && /^possible_(?:own_transfer|card_payment)/.test(d.estimate_reason||'')) {
      const side=JSON.stringify([r.direction,r.currency]);open.set(side,(open.get(side)||0)+r.amount_minor);
    }
    if(!['own_transfer','loan_proceeds','card_payment'].includes(d?.money_kind))continue;
    const why=d.money_kind==='card_payment' ? 'Card repayment excluded from income and spending; card purchases count as spending.'
      : d.money_kind==='loan_proceeds' || /\b(?:intercompany|inter[ -]entity) loan\b/i.test(r.description||'')
        ? 'Loan funding between owned accounts or entities excluded from income and spending.'
        : 'Movement between owned accounts or entities excluded from income and spending.';
    rows.push({txn_uid:r.txn_uid,posted_on:r.posted_on,account_slug:r.account_slug,account:r.account,
      direction:r.direction,currency:r.currency,amount:moneyText(r.amount_minor,r.currency),amount_minor:r.amount_minor,money_kind:d.money_kind,why,
      ...(d.estimated?{estimated:true,missing:d.estimate_reason}:{})});
    const key=JSON.stringify([d.money_kind,r.currency,r.direction]),g=groups.get(key)||
      {money_kind:d.money_kind,currency:r.currency,direction:r.direction,rows:0,amount:0n};
    g.rows++;g.amount+=BigInt(r.amount_minor);groups.set(key,g);
  }
  if(!rows.length)return undefined;
  rows.sort((a,b)=>a.posted_on.localeCompare(b.posted_on)||a.txn_uid.localeCompare(b.txn_uid));
  const moved=movedInDollars([...groups.values()],rows),in_dollars=moved && moved+stillCounted(open);
  return {...(in_dollars && {in_dollars}),row_count:rows.length,truncated:rows.length>limit,
    note:'Transfers, loans and card repayments are separate from income and spending. Amounts are gross posting legs by direction; the two sides of a transfer or repayment are not additive.'+
      (rows.length>limit?' The supporting list is partial. Read ordered txn rows for these money_kind values in the same accounts and dates to see the rest.':''),
    amounts:[...groups.values()].map(({amount,...g})=>({...g,amount:moneyText(Number(amount),g.currency),amount_minor:Number.isSafeInteger(Number(amount))?Number(amount):amount.toString()})),
    rows:rows.slice(0,limit)};
}
