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
      direction:r.direction,currency:r.currency,amount_minor:r.amount_minor,money_kind:d.money_kind,why,
      ...(d.estimated?{estimated:true,missing:d.estimate_reason}:{})});
    const key=JSON.stringify([d.money_kind,r.currency,r.direction]),g=groups.get(key)||
      {money_kind:d.money_kind,currency:r.currency,direction:r.direction,rows:0,amount:0n};
    g.rows++;g.amount+=BigInt(r.amount_minor);groups.set(key,g);
  }
  if(!rows.length)return undefined;
  rows.sort((a,b)=>a.posted_on.localeCompare(b.posted_on)||a.txn_uid.localeCompare(b.txn_uid));
  return {row_count:rows.length,truncated:rows.length>limit,
    note:'Transfers, loans and card repayments are separate from income and spending. Amounts are gross posting legs by direction; the two sides of a transfer or repayment are not additive.'+
      (rows.length>limit?' The supporting list is partial. Read ordered txn rows for these money_kind values in the same accounts and dates to see the rest.':''),
    amounts:[...groups.values()].map(({amount,...g})=>({...g,amount_minor:Number.isSafeInteger(Number(amount))?Number(amount):amount.toString()})),
    rows:rows.slice(0,limit)};
}
