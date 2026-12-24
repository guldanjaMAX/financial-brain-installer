import { minimizeConnectorValue } from './connector-minimize.js';

export const CONNECTOR_READ_SCOPE = Symbol('connector-read-scope');

const fail = () => Object.assign(new Error('The connection permission record needs owner review.'), { code: 'CONNECTOR_BOUNDARY_INVALID' });
const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
const ident = value => '"' + value.replaceAll('"','""') + '"';
const member = (column, list) => {
  const named=list.filter(value=>value!==null), clauses=[];
  if(named.length)clauses.push(`${column} IN (${named.map(quote).join(',')})`);
  if(list.includes(null))clauses.push(`${column} IS NULL`);
  return clauses.length?'('+clauses.join(' OR ')+')':'0';
};
const strings = values => {
  if (!Array.isArray(values) || values.length > 100 || values.some(v => typeof v !== 'string' || !v.length || v.length > 200 || v !== v.trim() || /[\x00-\x1f\x7f]/.test(v))) throw fail();
  return Object.freeze([...new Set(values)].sort());
};

const selectors=values=>{
  if(!Array.isArray(values) || values.length>100)throw fail();
  return Object.freeze([...strings(values.filter(value=>value!==null)),...(values.includes(null)?[null]:[])]);
};

export function immutableConnectorBoundary(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail();
  const sources = selectors(input.sources), categories = selectors(input.categories);
  if (!Array.isArray(input.accounts) || input.accounts.length > 100) throw fail();
  const accounts = input.accounts.map(a => {
    if (!a || Object.keys(a).sort().join(',') !== 'account_slug,tenant_id') throw fail();
    return Object.freeze({tenant_id: strings([a.tenant_id])[0], account_slug: strings([a.account_slug])[0]});
  }).sort((a,b) => JSON.stringify(a)<JSON.stringify(b)?-1:JSON.stringify(a)>JSON.stringify(b)?1:0);
  return Object.freeze({sources,categories,accounts:Object.freeze(accounts)});
}

// This lexer edits schema-qualified identifiers only. Strings and comments are
// opaque. Existing local classifier CTEs keep their own names and semantics.
export function connectorSqlTokens(sql) {
  const tokens = []; let i = 0;
  while (i < sql.length) {
    const start = i, char = sql[i];
    if (/\s/.test(char)) { i++; continue; }
    if (sql.startsWith('--',i)) { const end=sql.indexOf('\n',i); i=end<0?sql.length:end; continue; }
    if (sql.startsWith('/*',i)) { const end=sql.indexOf('*/',i+2); if(end<0)throw fail(); i=end+2; continue; }
    if (["'",'"','`','['].includes(char)) {
      const end = char === '[' ? ']' : char; let value = ''; i++; let closed = false;
      while (i < sql.length) {
        if (sql[i] === end) {
          if (char !== '[' && sql[i+1] === end) { value += end; i+=2; continue; }
          i++; closed=true; break;
        }
        value+=sql[i++];
      }
      if (!closed) throw fail();
      tokens.push({start,end:i,value:value.toLowerCase(),kind:char === "'"?'string':'word'}); continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i));
    if (word) { i+=word[0].length; tokens.push({start,end:i,value:word[0].toLowerCase(),kind:'word'}); }
    else { i++; tokens.push({start,end:i,value:char,kind:'punct'}); }
  }
  return tokens;
}

// Cloudflare refuses a statement over 100,000 characters, and a scoped money
// question repeats its rules at every level. Only the gaps between words shrink;
// quoted text is one token and stays exactly as written. SQLite reads only
// space, tab, newline, form feed and return as a gap: a no-break space is a
// letter to it, so a gap holding anything but those and comments stays as written.
function compactSql(sql) {
  let out='', end=0;
  for(const token of connectorSqlTokens(sql)) {
    const gap=sql.slice(end,token.start);
    out+=(/[^ \t\n\f\r]/.test(gap.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g,''))?gap:gap&&out?' ':'')+sql.slice(token.start,token.end); end=token.end;
  }
  return out;
}

function tableColumns(sql) {
  const tokens=connectorSqlTokens(String(sql)), columns=new Set();
  for(let i=1;i<tokens.length-1;i++) if (['(',','].includes(tokens[i-1].value) && tokens[i].kind==='word' &&
    ['text','integer','real','blob','numeric'].includes(tokens[i+1].value)) columns.add(tokens[i].value);
  return columns;
}

export async function connectorScopedEnvironment(env, grant, { onDecision = () => {} } = {}) {
  onDecision({kind:'scope'});
  const scope = immutableConnectorBoundary(grant.dataBoundary);
  const omittedEvidence=new Set();
  const schema = await env.DB.prepare("SELECT name,sql,type FROM sqlite_schema WHERE type IN ('table','view')").all();
  if (!Array.isArray(schema?.results) || schema.results.length > 1024) throw fail();
  const tables = new Map(schema.results.filter(row => /^[a-z_][a-z0-9_]*$/i.test(row.name)).map(row => [row.name.toLowerCase(),tableColumns(row.sql)]));
  // One list per tenant, not one OR per account: Cloudflare refuses conditions
  // more than 100 deep, and one money question repeats this check at every level.
  const account = alias => scope.accounts.length ? '(' + [...new Set(scope.accounts.map(a=>a.tenant_id))].map(tenant=>`(${alias}.tenant_id=${quote(tenant)} AND ${member(alias+'.account_slug',
    scope.accounts.filter(a=>a.tenant_id===tenant).map(a=>a.account_slug))})`).join(' OR ') + ')' : '0';
  const document = alias => `${member(alias+'.source',scope.sources)} AND ${member(alias+'.category',scope.categories)}
    AND NOT EXISTS (SELECT 1 FROM main.fin_accounts cb_link WHERE cb_link.source_doc_uid=${alias}.doc_uid AND NOT COALESCE((${permittedAccount('cb_link')}),0))
    AND NOT EXISTS (SELECT 1 FROM main.fin_transactions cb_link_tx WHERE cb_link_tx.source_doc_uid=${alias}.doc_uid AND NOT COALESCE((${accountExists('cb_link_tx')}),0))
    AND (CASE WHEN json_valid(${alias}.meta) THEN json_extract(${alias}.meta,'$.account_slug') END IS NULL OR
      ${scope.accounts.length ? '('+scope.accounts.map(a=>`(CASE WHEN json_valid(${alias}.meta) THEN json_extract(${alias}.meta,'$.account_slug') END=${quote(a.account_slug)} AND COALESCE(CASE WHEN json_valid(${alias}.meta) THEN json_extract(${alias}.meta,'$.tenant_id') END,'primary')=${quote(a.tenant_id)})`).join(' OR ')+')':'0'})`;
  const permittedAccount = alias => `${account(alias)} AND ${member(alias+'.source_feed',scope.sources)}`;
  const accountExists = alias => `EXISTS (SELECT 1 FROM mq_cb_ok cb_a WHERE cb_a.tenant_id=${alias}.tenant_id AND cb_a.account_slug=${alias}.account_slug)`;
  const permittedAssignment = (alias, plaid) => `EXISTS (SELECT 1 FROM mq_cb_ok cb_a
    WHERE cb_a.tenant_id=${alias}.tenant_id
      AND ((cb_a.source_feed='bank-feed:'||${alias}.item_ref
        AND (cb_a.external_ref=${alias}.account_ref${plaid?` OR cb_a.external_ref=${alias}.provider_account_id`:''}))
        OR (cb_a.source_feed IS NULL AND cb_a.external_ref=${alias}.account_ref)))`;
  const permittedItem = alias => `EXISTS (SELECT 1 FROM mq_cb_ok cb_a
    WHERE cb_a.tenant_id=${alias}.tenant_id
      AND (cb_a.source_feed='bank-feed:'||${alias}.item_ref OR (cb_a.source_feed IS NULL AND (
        EXISTS (SELECT 1 FROM main.plaid_account_entity_assignments cb_p
          WHERE cb_p.tenant_id=cb_a.tenant_id AND cb_p.item_ref=${alias}.item_ref AND cb_p.account_ref=cb_a.external_ref)
        OR EXISTS (SELECT 1 FROM main.simplefin_account_assignments cb_s
          WHERE cb_s.tenant_id=cb_a.tenant_id AND cb_s.item_ref=${alias}.item_ref AND cb_s.account_ref=cb_a.external_ref)))))`;
  // A permitted row can still belong to the previous Item after a move.
  // Its environment and removal metadata must follow the same row grants.
  const historical = ['fin_balance_snapshots','fin_transactions','fin_account_coverage','fin_statements','fin_obligations']
    .filter(table=>tables.has(table)).map(table=>`SELECT cb_old.tenant_id,cb_old.source_feed FROM main.${table} cb_old
      JOIN mq_cb_ok cb_a USING (tenant_id,account_slug)
      ${table==='fin_transactions' ? 'WHERE '+member('cb_old.category',scope.categories) : ''}`).join(' UNION ALL ');
  const predicate = (table,columns) => {
    const a='cb_r';
    if (table === 'documents') return document(a);
    if (table === 'chunks') return `EXISTS (SELECT 1 FROM main.documents cb_d WHERE cb_d.doc_uid=${a}.doc_uid AND ${document('cb_d')})`;
    if (table === 'sources') return member(a+'.name',scope.sources);
    if (table === 'sync_runs') return member(a+'.source',scope.sources);
    if (table === 'fin_accounts') return permittedAccount(a);
    if (['bank_feed_items', 'simplefin_connections', 'plaid_revocation_outbox'].includes(table)) return permittedItem(a);
    if (table === 'plaid_account_entity_assignments') return permittedAssignment(a,true);
    if (table === 'simplefin_account_assignments') return permittedAssignment(a,false);
    if (table === 'fin_transactions') return `${accountExists(a)} AND ${member(a+'.source_feed',scope.sources)} AND ${member(a+'.category',scope.categories)}`;
    if (table === 'fin_account_links') return ['manual_account_slug','live_account_slug'].map(field=>
      `EXISTS (SELECT 1 FROM mq_cb_ok cb_a WHERE cb_a.tenant_id=${a}.tenant_id AND cb_a.account_slug=${a}.${field})`).join(' AND ');
    if (table === 'fin_entities') return `EXISTS (SELECT 1 FROM mq_cb_ok cb_a WHERE cb_a.tenant_id=${a}.tenant_id AND cb_a.entity_slug=${a}.entity_slug)`;
    if (columns.has('tenant_id') && columns.has('account_slug')) return accountExists(a) + (columns.has('source_feed') ? ` AND ${member(a+'.source_feed',scope.sources)}` : '');
    // Operational singletons carry no corpus, account or credential content.
    if (['install_state','write_barrier'].includes(table)) return '1';
    return '0';
  };
  const rewrite = sql => {
    const tokens = connectorSqlTokens(sql), first=tokens[0]?.value;
    // Compilation-only probes never execute a corpus read. Keeping their
    // original shape preserves the existing money SQL safety/plan validator.
    if (first === 'explain' || /^(?:SELECT name,type,tbl_name,rootpage|SELECT name,sql,type) FROM sqlite_schema\b/i.test(sql)) return sql;
    if (!['select','with','values'].includes(first) || tokens.some(t=>t.kind!=='string' && t.value===';')) throw fail();
    if (tokens.some(t=>t.kind==='word' && t.value.startsWith('mq_cb_'))) throw fail();
    const referenced = new Set(tokens.filter(t=>tables.has(t.value)).map(t=>t.value));
    // FTS is only a candidate-id/rank index. Every hydration joins the scoped
    // documents/chunks CTEs. Money's existing validator excludes direct FTS SQL.
    for (const table of [...referenced]) if (table.startsWith('chunks_fts') || table.startsWith('sqlite_')) referenced.delete(table);
    const edits = [];
    for (let i=0;i<tokens.length;i++) {
      const t=tokens[i], n=tokens[i+1], last=tokens[i+2];
      if (n?.value==='.' && last && tables.has(last.value)) {
        if (t.value!=='main') throw fail();
        if (referenced.has(last.value)) edits.push({start:t.start,end:last.end,text:'mq_cb_'+last.value});
        i+=2;
      }
      // A scoped CTE has no base-table index. The original safety plan remains
      // checked above; removing this hint does not change selected row values.
      if (t.kind==='word' && t.value==='indexed' && n?.value==='by' && last?.kind==='word') edits.push({start:t.start,end:last.end,text:''});
    }
    let body=sql;
    for(const edit of edits.sort((a,b)=>b.start-a.start)) body=body.slice(0,edit.start)+edit.text+body.slice(edit.end);
    if (!referenced.size) { onDecision({kind:'read',tables:0}); return body; }
    // The approved accounts are named once; every rule below asks this one list.
    const ctes=[`mq_cb_ok AS MATERIALIZED (SELECT tenant_id,account_slug,source_feed,external_ref,entity_slug FROM main.fin_accounts cb_a WHERE ${permittedAccount('cb_a')})`];
    if (historical && ['bank_feed_items','simplefin_connections','plaid_revocation_outbox'].some(table=>referenced.has(table)))
      ctes.push(`mq_cb_prior AS MATERIALIZED (SELECT tenant_id,source_feed FROM (${historical}) cb_p WHERE ${member('cb_p.source_feed',scope.sources)})`);
    for (const table of referenced) {
      let projection='cb_r.*';
      if (table==='sources') projection=[...tables.get(table)].map(column=>column==='document_count'
        ? `(SELECT COUNT(*) FROM main.documents cb_d WHERE cb_d.source=cb_r.name AND ${document('cb_d')}) AS document_count`
        : ['sync_cursor','scope','notes'].includes(column)?`NULL AS ${ident(column)}`:`cb_r.${ident(column)}`).join(',');
      // Money's environment check needs the saved Item, even inside a scoped
      // connection. Expose only its exact permitted-account metadata to the
      // trusted reader. Credential and other connection fields stay NULL.
      if (table==='bank_feed_items' || table==='simplefin_connections') {
        const metadata=new Set(table==='bank_feed_items'
          ? ['tenant_id','item_ref','environment','status','last_synced_at','removed_at','connected_at']
          : ['tenant_id','item_ref']);
        projection=[...tables.get(table)].map(column=>metadata.has(column)
          ? `cb_r.${ident(column)}` : `NULL AS ${ident(column)}`).join(',');
      }
      const where=predicate(table,tables.get(table));
      if(where==='0' && /^(?:fin_|bank_|plaid_|simplefin_)/.test(table))omittedEvidence.add(table);
      const history=historical && ['bank_feed_items','simplefin_connections','plaid_revocation_outbox'].includes(table)
        ? ` UNION SELECT ${projection} FROM main.${ident(table)} cb_r
          WHERE (cb_r.tenant_id,'bank-feed:'||cb_r.item_ref) IN (SELECT tenant_id,source_feed FROM mq_cb_prior)` : '';
      ctes.push(`mq_cb_${table} AS MATERIALIZED (SELECT ${projection} FROM main.${ident(table)} cb_r WHERE ${where}${history})`);
      ctes.push(`${ident(table)} AS (SELECT * FROM mq_cb_${table})`);
    }
    onDecision({kind:'read',tables:referenced.size});
    return compactSql(`WITH ${ctes.join(',')} SELECT * FROM (\n${body}\n)`);
  };
  const database = minimize => ({ prepare(sql) {
    const scopedSql=rewrite(sql);
    const statement=binds => {
      const base=env.DB.prepare(scopedSql), bound=binds.length?base.bind(...binds):base;
      return {
        bind:(...next)=>statement(next),
        all:async()=>{ const result=await bound.all(); return minimize?minimizeConnectorValue(result):result; },
        first:async()=>{ const result=await bound.first(); return minimize?minimizeConnectorValue(result):result; },
      };
    };
    return statement([]);
  } });
  const limitEvidence=value=>{
    if(!omittedEvidence.size)return value;
    const reason='Supporting evidence has no reviewed source/account mapping in this connection: '+[...omittedEvidence].sort().join(', ')+'. Its monetary impact is unknown.';
    const missing='Review those supporting evidence mappings and independently check the permitted accounts and amounts against their approved statements.';
    const visit=input=>{
      if(typeof input==='string' && /^\s*[\[{]/.test(input)) {
        try {return JSON.stringify(visit(JSON.parse(input)));}catch{return input;}
      }
      if(Array.isArray(input))return input.map(visit);
      if(!input || typeof input!=='object')return input;
      const result={...input};
      for(const [key,item] of Object.entries(input)) if(key!=='confidence') result[key]=visit(item);
      const c=input.confidence;
      if(c && Number.isFinite(c.percent)) {
        const percent=Math.min(c.percent,89), band=percent>=70?'Medium':'Low';
        result.confidence={...c,percent,...(c.band?{band}:{}),...(c.level?{level:band}:{}),
          reasons:[...new Set([...(c.reasons||c.basis||[]),reason])],missing:[...new Set([...(c.missing||[]),missing])]};
        if(c.basis)result.confidence.basis=[...new Set([...c.basis,reason])];
        if(typeof input.confidence_text==='string')result.confidence_text=`Confidence: ${band} (${percent}%)\nReasons: ${result.confidence.reasons.join(' ')}\nMissing: ${result.confidence.missing.join(' ')}`;
      }
      return result;
    };
    return visit(value);
  };
  return {env:{...env,DB:database(false),[CONNECTOR_READ_SCOPE]:scope},
    retrievalEnv:{...env,DB:database(true),[CONNECTOR_READ_SCOPE]:scope},scope,limitEvidence};
}
