import { moneyText } from './money-format.js';

// A deposits total holds every credit on every account. Money the owner moved
// and card or loan payments that arrived are in it: name them as parts.
const DEPOSIT_PARTS = { received:'received from outside',own_transfer:"moved in from the owner's own accounts",
  maybe_transfer:"that may be the owner's own money moved between accounts (the same amount left another account within three days)",
  loan_proceeds:'borrowed money',card_payment:'card payments arriving on a card',loan_payment:'loan payments arriving on a loan',refund:'refunds',other:'other credits' };
export function moneyDepositParts({snapshot,decisions,period,accountSlugs,totals}) {
  const byId=new Map(decisions.map(d=>[d.id,d])),key=r=>JSON.stringify([r.tenant_id,r.side,r.currency]),groups=new Map(),left=new Map();
  // The other half of an unproved move is still an ordinary payment. Until it
  // is settled, the credit is never stated as money from outside.
  const amountKey=r=>JSON.stringify([r.tenant_id,r.currency,r.amount_minor]);
  for(const r of snapshot.rows)if(r.direction==='outflow' && byId.get(r.id)?.money_kind==='ordinary')left.set(amountKey(r),[...left.get(amountKey(r))||[],r]);
  const maybeMoved=r=>left.get(amountKey(r))?.some(o=>o.account_identity!==r.account_identity && Math.abs(Date.parse(o.posted_on)-Date.parse(r.posted_on))<=3*86400000);
  for(const r of snapshot.rows) {
    if(r.direction!=='inflow' || !(r.amount_minor>0) || accountSlugs && !accountSlugs.includes(r.account_slug) ||
        r.posted_on<period.from || r.posted_on>period.to)continue;
    const kind=byId.get(r.id)?.money_kind,parts=groups.get(key(r))||new Map();
    const part=kind==='ordinary' && !['card','loan','line_of_credit'].includes(r.account_kind) ? (maybeMoved(r) ? 'maybe_transfer' : 'received') : DEPOSIT_PARTS[kind] ? kind : 'other';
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

// Separate gross movement legs from operating income/spending. Both account
// legs remain auditable; never add them together as one economic payment.
export function moneyMovementExclusions({snapshot,decisions,period,accountSlugs}, limit=20) {
  const byId=new Map(decisions.map(d=>[d.id,d])),groups=new Map(),rows=[];
  for(const r of snapshot.rows) {
    const d=byId.get(r.id);
    if(!['own_transfer','loan_proceeds','card_payment'].includes(d?.money_kind) ||
        accountSlugs && !accountSlugs.includes(r.account_slug) ||
        period && (r.posted_on<period.from || r.posted_on>period.to))continue;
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
  const in_dollars=movedInDollars([...groups.values()],rows);
  return {...(in_dollars && {in_dollars}),row_count:rows.length,truncated:rows.length>limit,
    note:'Transfers, loans and card repayments are separate from income and spending. Amounts are gross posting legs by direction; the two sides of a transfer or repayment are not additive.'+
      (rows.length>limit?' The supporting list is partial. Read ordered txn rows for these money_kind values in the same accounts and dates to see the rest.':''),
    amounts:[...groups.values()].map(({amount,...g})=>({...g,amount:moneyText(Number(amount),g.currency),amount_minor:Number.isSafeInteger(Number(amount))?Number(amount):amount.toString()})),
    rows:rows.slice(0,limit)};
}
