import { connectorSqlTokens } from './connector-read-boundary.js';
import { MONEY_TABLE_COLUMNS } from './money-query-columns.js';

// SQL can otherwise turn a secret into characters or an encoded numeric array
// before a response redactor sees it. This pilot admits direct text fields and
// one flat numeric query. The general local/owner SQL path is unchanged.
const functions=new Set(['sum','count','total','min','max','avg','abs','round','coalesce','ifnull','nullif','date','strftime']);
const textFields=new Set(['title','uri','description','payee','payer_group','label','account_label','institution','legal_name','display_label',
  'source_locator','external_id','external_ref','identity_json','provider_account_id','account_ref','source_account_id','meta','notes',
  'question','answer','citations','error','failure_evidence','payload_json','not_included','counterparty','unparsed_reason','tax_class',
  'holds','relationship','fixed_scope','source_iso_currency_code','source_unofficial_currency_code','source_amount_decimal']);
// Only public money shapes can supply CASE operands. Text-bearing fields
// retain the existing direct-projection rule; they cannot become numeric oracles.
const numericFields = new Set(Object.values(MONEY_TABLE_COLUMNS).flat().filter(name =>
  /(?:_minor|_bp|_rows|_count|_index|_days)$/.test(name) || ['amount','id','pending','estimated','possible_transfer','proved','unique_match',
    'in_matches','out_matches','line_count_stated','tax_year','readable','restricted','personal_guarantee',
    'acknowledged_incomplete','walk_complete','files_seen','docs_added','docs_updated','docs_unchanged','proposed_deletes',
    'docs_refused','docs_failed','metrics_version','provider_check_complete','duplicate_rows_removed',
    'rows_outside_account_dates','coverage_verified','date_reliable','target_row_id','out_id','in_id'].includes(name)));
const comparisonFields = new Set(['tenant_id','account_slug','direction','currency','posted_on','pending',
  'category','category_basis_state','basis_state','movement_classification','money_kind','payment_kind','side',
  'account_kind','feed_kind','estimated','possible_transfer','status','coverage_status','period_start','period_end',
  'as_of_date','opened_on','closed_on','covered_from','covered_to']);
function queryTables(tokens) {
  const tables = new Map();
  let depth = 0, inFrom = false;
  for (let i=0;i<tokens.length;i++) {
    const t=tokens[i];
    if (t.value==='(') depth++;
    if (t.value===')') depth--;
    if (depth!==0 || t.kind==='string') continue;
    if (['where','group','having','order','limit','window'].includes(t.value)) inFrom=false;
    if (t.value!=='from' && !(inFrom && ['join',','].includes(t.value))) continue;
    inFrom=true;
    let table=tokens[++i];
    if (tokens[i+1]?.value==='.') {
      if (table?.value!=='main') return null;
      table=tokens[i+=2];
    }
    if (!['word','string'].includes(table?.kind) || !Object.hasOwn(MONEY_TABLE_COLUMNS,table.value)) return null;
    tables.set(table.value,table.value);
    if (tokens[i+1]?.value==='as') {
      const alias=tokens[i+2];
      if (!['word','string'].includes(alias?.kind)) return null;
      tables.set(alias.value,table.value); i+=2;
    } else if (['word','string'].includes(tokens[i+1]?.kind) && !['where','join','left','right','inner','outer','cross','full','on','using',
      'group','having','order','limit','window','indexed','not'].includes(tokens[i+1].value)) {
      tables.set(tokens[++i].value,table.value);
    }
  }
  return tables;
}
function numericCases(tokens,sql,tables) {
  const result=[];
  for (let i=0;i<tokens.length;i++) {
    if (tokens[i].kind!=='word' || tokens[i].value!=='case') { result.push(tokens[i]); continue; }
    // A searched CASE must be the complete argument of one reviewed aggregate.
    if (tokens[i-1]?.value!=='(' || tokens[i-2]?.kind!=='word' ||
      !['sum','count','avg','min','max'].includes(tokens[i-2].value)) return null;
    let at=i+1;
    const take=value=>tokens[at]?.value===value && tokens[at]?.kind!=='string' ? (++at,true) : false;
    const scalar=(column=true,string=true)=>{
      const start=at;
      if (take('null')) return true;
      if (string && tokens[at]?.kind==='string') { at++; return true; }
      if (['+','-'].includes(tokens[at]?.value)) at++;
      const match=/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i.exec(sql.slice(tokens[at]?.start));
      if (match) {
        const end=tokens[at].start+match[0].length;
        while(tokens[at] && tokens[at].end<=end)at++;
        if(tokens[at-1]?.end===end)return true;
      }
      at=start;
      if (!column || tokens[at]?.kind!=='word') return false;
      let name=tokens[at++].value, table;
      if (take('.')) { table=tables.get(name); name=tokens[at++]?.value; if(!table)return false; }
      const present=table ? MONEY_TABLE_COLUMNS[table].includes(name) :
        [...tables.values()].some(value=>MONEY_TABLE_COLUMNS[value].includes(name));
      if (!present || textFields.has(name) || !(string ? comparisonFields.has(name) || numericFields.has(name) : numericFields.has(name))) { at=start; return false; }
      return true;
    };
    const comparison=()=>{
      if (take('not')) return comparison();
      if (take('(')) { if(!condition() || !take(')'))return false; return true; }
      if (!scalar()) return false;
      if (take('is')) { take('not'); return take('null'); }
      const negated=take('not');
      if (take('between')) return scalar() && take('and') && scalar();
      if (take('in')) {
        if (!take('(') || !scalar()) return false;
        while(take(',')) if(!scalar())return false;
        return take(')');
      }
      if (negated) return false;
      const first=tokens[at]?.value;
      if (!['=','<','>','!'].includes(first)) return false;
      at++;
      if (first==='!' && !take('='))return false;
      if (['<','>'].includes(first) && !take('=')) { if(first==='<')take('>'); }
      return scalar();
    };
    const condition=()=>{
      if(!comparison())return false;
      while (tokens[at]?.kind==='word' && ['and','or'].includes(tokens[at].value)) { at++; if(!comparison())return false; }
      return true;
    };
    if (!take('when') || !condition() || !take('then') || !scalar(true,false) ||
      !take('else') || !scalar(false,false) || !take('end') || tokens[at]?.value!==')') return null;
    result.push({kind:'number',value:'0'}); i=at-1;
  }
  return result;
}
function directProjection(tokens) {
  let i=0;
  while(i<tokens.length) {
    if (tokens[i]?.kind!=='word' && tokens[i]?.value!=='*') return false;
    i++;
    if (tokens[i]?.value==='.') { i++; if(tokens[i]?.kind!=='word' && tokens[i]?.value!=='*')return false; i++; }
    if (tokens[i]?.value==='as') {i++; if(tokens[i]?.kind!=='word')return false; i++;}
    if(i===tokens.length)return true;
    if(tokens[i++]?.value!==',')return false;
  }
  return false;
}
export function connectorQueryPermitted(sql,onDecision=()=>{}) {
  onDecision({kind:'query_policy'});
  if(typeof sql!=='string')return false;
  let tokens;
  try { tokens=connectorSqlTokens(sql); } catch {return false;}
  if(tokens.at(-1)?.value===';')tokens.pop();
  if(tokens.some(t=>t.kind!=='string' && t.value===';'))return false;
  try {
    const tables=queryTables(tokens);
    if(!tables)return false;
    tokens=numericCases(tokens,sql,tables);
    if(!tokens)return false;
  } catch { return false; }
  if(tokens[0]?.value!=='select' || tokens.filter(t=>t.kind==='word' && t.value==='select').length!==1 ||
    tokens.some(t=>t.kind==='word' && ['with','union','intersect','except','cast','case','like','glob','match'].includes(t.value)))return false;
  for(let i=0;i<tokens.length-1;i++) if(tokens[i].kind==='word' && tokens[i+1].value==='(' &&
    !functions.has(tokens[i].value) && !['in','over'].includes(tokens[i].value))return false;
  const from=tokens.findIndex(t=>t.kind==='word' && t.value==='from');
  if(from<0)return !tokens.some(t=>t.kind==='word' && textFields.has(t.value));
  const hasText=tokens.some(t=>t.kind==='word' && textFields.has(t.value));
  if(!hasText)return true;
  return directProjection(tokens.slice(1,from)) && !tokens.slice(from+1).some(t=>t.kind==='word' && textFields.has(t.value));
}
