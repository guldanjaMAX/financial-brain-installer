import { activeChunkSql } from './retained-ingest.js';
import { prepare, preparedPayloadDigest } from './commit-boundary.js';
import { prepareD1RefreshDocument, expectedD1ContentHash, chunkText, chunkGeometry } from './store.js';
import { sanitizeEnvelope, scanEnvelope } from './secret-scan.js';
import { restampFirstPartySourceProvenance } from './provenance-receipt.js';
import { gmailLabelDecision } from './gmail-policy.js';
import { gmailDigest, parseGmailBinding, gmailRefreshError } from './gmail-refresh-protocol.js';
import { gmailAuthority, authorizationGuard } from './gmail-refresh.js';
import { HISTORY_CURSOR_FORMAT, HISTORY_BRIDGE_VERSION, parseHistoryCursor, transitionHistory } from './gmail-history-protocol.js';
const guard=(predicate,...args)=>prepare(`INSERT INTO sources(name,kind,status,created_at) VALUES(CASE WHEN ${predicate}
  THEN 'gmail' ELSE json_extract('{}','refresh-fence') END,'gmail','error','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(...args);
export function createGmailHistoryAdapter({env,row}) {
  const binding=parseGmailBinding(row.binding);
  if(row.mode!=='laptop' || row.kind!=='gmail' || binding.source!==row.source)throw gmailRefreshError();
  return {binding:row.binding,cursorFormat:HISTORY_CURSOR_FORMAT,bridgeVersion:HISTORY_BRIDGE_VERSION,
    async fromLaptop(proposal,state) {
      const current=await gmailAuthority(env);
      if(current.installation!==binding.installation || current.state_hash!==binding.consent)throw gmailRefreshError();
      const c=parseHistoryCursor(state.cursor);
      if(proposal?.type==='retry') {
        if(Object.keys(proposal).sort().join(',')!=='from,type')throw gmailRefreshError();
        const rows=await env.DB.prepare("SELECT item_id FROM refresh_history_items WHERE source=? AND state='blocked' ORDER BY item_id LIMIT 100").bind(row.source).all();
        proposal={...proposal,ids:(rows.results??[]).map(x=>x.item_id)};
      }
      const next=transitionHistory(proposal,state.cursor),n=parseHistoryCursor(next.nextCursor);
      const guards=[authorizationGuard(env,{...row,mode:'cloud'},current)];
      const tail=[];
      if(proposal.type==='retry') {
        guards.push(prepare("UPDATE refresh_history_items SET state='pending',obligation=NULL WHERE source=?1 AND item_id IN (SELECT value FROM json_each(?2))").bind(row.source,JSON.stringify(proposal.ids)));
        tail.push(prepare('UPDATE refresh_history_loads SET catchup_done=0 WHERE source=?').bind(row.source));
      }
      if(proposal.type==='page') {
        const key=JSON.stringify(c.phase==='inventory'?c.pageToken:[c.history,c.continuation]);
        guards.push(prepare('INSERT INTO refresh_history_pages(source,epoch,phase,page_key) VALUES(?,?,?,?)')
          .bind(row.source,c.epoch,c.phase,key));
        // One JSON bind avoids both the D1 bind limit and a 500-statement page.
        guards.push(prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state)
          SELECT ?1,value,?2,'pending' FROM json_each(?3) WHERE 1
          ON CONFLICT(source,item_id) DO UPDATE SET epoch=excluded.epoch,state='pending',obligation=NULL`)
          .bind(row.source,c.epoch,JSON.stringify(proposal.page.ids)));
      }
      if(proposal.type==='catchup')tail.push(prepare('UPDATE refresh_history_loads SET catchup_done=0 WHERE source=?').bind(row.source));
      if(proposal.type==='expired') {
        tail.push(prepare('UPDATE refresh_history_loads SET baseline_done=0,catchup_done=0 WHERE source=?').bind(row.source));
        // A fresh complete inventory will see anything newly eligible. Prior
        // exclusions without canonical data have nothing to reconcile; retained
        // data still needs explicit reconciliation, even if its receipt is wrong.
        tail.push(prepare(`UPDATE refresh_history_items SET epoch=? WHERE source=? AND state='excluded'
          AND NOT EXISTS(SELECT 1 FROM documents d WHERE d.source=refresh_history_items.source
            AND d.source_id=refresh_history_items.item_id AND d.deleted_at IS NULL)`).bind(n.epoch,row.source));
      }
      if(c.phase==='inventory' && n.phase==='catchup')tail.push(prepare('UPDATE refresh_history_loads SET baseline_done=1 WHERE source=?').bind(row.source));
      if(n.phase==='ready')tail.push(prepare('UPDATE refresh_history_loads SET catchup_done=1 WHERE source=? AND baseline_done=1').bind(row.source));
      if(proposal.type!=='message')return {...next,guards:[...guards,...tail]};
      const id=proposal.id,result=proposal.result;
      guards.push(guard(`EXISTS(SELECT 1 FROM refresh_history_items WHERE source=? AND item_id=? AND epoch=? AND state='pending')`,row.source,id,c.epoch));
      if(!result || !['loaded','excluded','blocked'].includes(result.outcome))throw gmailRefreshError();
      let outcome=result.outcome,envelope,hash=null,prepared,expectedChunks=null;
      if(outcome==='loaded') {
        const incoming=result.envelope;
        if(incoming?.source_type!==row.source || incoming.source_id!==id || incoming.source_original_receipt ||
          incoming.metadata?.part_of || incoming.metadata?.family_of || incoming.metadata?.part_count ||
          typeof incoming.content!=='string' || new TextEncoder().encode(incoming.content).length>450000 ||
          !gmailLabelDecision(incoming.metadata?.labels,{since:binding.since,
            internalDate:incoming.occurred_at?String(Date.parse(incoming.occurred_at)):null}).allowed)throw gmailRefreshError();
        envelope=restampFirstPartySourceProvenance(sanitizeEnvelope(incoming),{textSource:'native',textReliable:incoming.text_reliable===true});
        if(scanEnvelope(envelope).shouldRefuse || Object.keys(incoming.partial_flags??{}).length)outcome='blocked';
        // An owner removal or legacy structural family is an explicit coverage
        // obligation; a baseline must never resurrect or duplicate it.
        const conflict=await env.DB.prepare(`SELECT 1 present FROM owner_removals WHERE family_uid=?1 AND restored_at IS NULL
          UNION ALL SELECT 1 FROM documents WHERE source=?2 AND source_id<>?3 AND (json_extract(meta,'$.part_of') IN (?1,?3) OR json_extract(meta,'$.family_of') IN (?1,?3)) LIMIT 1`)
          .bind(row.source+':'+id,row.source,id).first();
        if(conflict)outcome='blocked';
        if(outcome==='loaded') {
          guards.push(guard(`NOT EXISTS(SELECT 1 FROM owner_removals WHERE family_uid=? AND restored_at IS NULL)`,row.source+':'+id));
          expectedChunks=chunkText(envelope.content,{header:envelope.title?'['+envelope.title+']':'',...chunkGeometry(env)}).length;
          if(expectedChunks>20)outcome='blocked';
          if(outcome==='loaded') {
          hash=await expectedD1ContentHash(env,envelope);
          prepared=await prepareD1RefreshDocument(env,envelope,{digest:await gmailDigest(JSON.stringify([HISTORY_BRIDGE_VERSION,state.cursor,envelope])),observedAt:Date.now()});
          }
        }
      }
      if(outcome==='excluded') {
        // Policy/delete evidence cannot erase a retained record. Keep it visible
        // for the existing reviewed removal/reconciliation flow.
        const prior=await env.DB.prepare('SELECT 1 present FROM documents WHERE source=? AND source_id=? AND deleted_at IS NULL').bind(row.source,id).first();
        if(prior)outcome='blocked';
        else guards.push(guard('NOT EXISTS(SELECT 1 FROM documents WHERE source=? AND source_id=? AND deleted_at IS NULL)',row.source,id));
      }
      const receipt=prepare(`UPDATE refresh_history_items SET state=?,content_hash=?,expected_chunks=?,obligation=? WHERE source=? AND item_id=? AND epoch=?`)
        .bind(outcome,hash,expectedChunks,outcome==='blocked'?'GMAIL_HISTORY_CONTENT_PENDING':null,row.source,id,c.epoch);
      if(outcome==='loaded')tail.unshift(guard(`EXISTS(SELECT 1 FROM documents d WHERE d.source=? AND d.source_id=? AND d.content_hash=?
        AND d.deleted_at IS NULL AND ?4>0 AND ?4=(SELECT count(*) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
        AND 0=(SELECT min(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
        AND ?4-1=(SELECT max(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')}))`,row.source,id,hash,expectedChunks));
      // A canonical accepted-part proof and the obligation receipt are in the
      // same item transaction, after text/chunks/outbox finalization.
      const statements=prepared?.atomic_statements;
      if(!statements)return {...next,coverage:outcome,guards:[...guards,...tail,receipt]};
      return {...next,coverage:outcome,guards,item:{id,revision:String(n.sequence)+':'+hash,order:n.sequence,
        payloadHash:await preparedPayloadDigest(statements),textBytes:new TextEncoder().encode(envelope.content).length,chunks:prepared.chunks,
        statements:statements.slice(0,1),debt:[...statements.slice(1),...tail,receipt]}};
    }};
}
