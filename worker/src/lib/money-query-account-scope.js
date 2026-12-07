// Evidence-only scope, never an amount or confidence certificate. Recognize
// literal conjunctions including account IN lists without guessing the account
// population from result rows (an empty requested account still needs coverage).
export function moneyQueryAccountSlugs({tokens}, coverage, requested) {
  const words=tokens.filter(t=>t.kind==='word').map(t=>t.v);
  if(tokens[0]?.v!=='select' || words.filter(w=>w==='select').length!==1 ||
      words.filter(w=>w==='from').length!==1 ||
      words.some(w=>['join','union','except','intersect','or','not'].includes(w)))return requested;
  const from=tokens.findIndex(t=>t.kind==='word' && t.v==='from');
  if(!['txn','coverage'].includes(tokens[from+1]?.v))return requested;
  const start=tokens.findIndex((t,i)=>i>from && t.kind==='word' && t.v==='where');
  if(start<0)return requested;
  const predicates=[];let atom=[],depth=0,between=false;
  for(const token of tokens.slice(start+1)) {
    if(!depth && token.kind==='word' && ['group','order','limit','having','window'].includes(token.v))break;
    if(token.kind==='punctuation' && token.v==='(')depth++;
    if(token.kind==='punctuation' && token.v===')')depth--;
    if(!depth && token.kind==='word' && token.v==='between')between=true;
    if(!depth && token.kind==='word' && token.v==='and') {
      if(between)between=false;
      else {predicates.push(atom);atom=[];continue;}
    }
    atom.push(token);
  }
  predicates.push(atom);
  const filters=[];
  for(let parts of predicates) {
    if(parts[1]?.v==='.')parts=parts.slice(2);
    const field=parts[0];
    // A posting currency does not identify the account's recorded currency;
    // foreign-currency activity must retain that account's freshness warnings.
    if(field?.kind!=='word' || !['account_slug','account_identity','account','tenant_id','entity','side'].includes(field.v))continue;
    let values;
    if(parts.length===3 && parts[1].v==='=' && parts[2].kind==='string')values=[parts[2]];
    else if(parts[1]?.v==='in' && parts[2]?.v==='(' && parts.at(-1)?.v===')') {
      const list=parts.slice(3,-1);
      if(!list.length || list.length%2!==1 || list.some((t,i)=>i%2?t.v!==',':t.kind!=='string'))continue;
      values=list.filter((_,i)=>i%2===0);
    }
    if(values)filters.push([field.v,values.map(t=>t.raw.slice(1,-1).replaceAll("''", "'"))]);
  }
  if(!filters.length)return requested;
  return coverage.filter(c=>(!requested || requested.includes(c.account_slug)) &&
    filters.every(([field,values])=>values.includes(c[field]))).map(c=>c.account_slug);
}
