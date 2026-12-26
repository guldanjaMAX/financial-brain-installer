import { createHash } from 'node:crypto';
import { refreshCheckpoint } from './source-progress-policy.mjs';
import { createRefreshBudget } from '../worker/src/lib/refresh-runner.js';
const checkpoint = cursor => { const {position,...metadata}=refreshCheckpoint(cursor);
  return {...metadata,checkpoint_revision:'sha256:'+createHash('sha256').update(JSON.stringify(position)).digest('hex')}; };
const failure=()=>Object.assign(new Error('Laptop refresh is incomplete. Its saved checkpoint is retained.'),{code:'REFRESH_OWNERSHIP_UNVERIFIED'});

// The local reader produces bounded JSON proposals. Only the bound Worker's
// reviewed builder can turn these into prepared record/debt/cursor statements.
export function createLaptopRefreshBridge({client,adapter,now,limits,transport}={}) {
  return {binding:adapter.binding,cursorFormat:adapter.cursorFormat,bridgeVersion:adapter.bridgeVersion,
    async run({source,state,lease}) {
      const budget=createRefreshBudget({now,limits,transport});let owned,failed=true;
      const result={status:'partial',committed:0,replayed:0};
      try {
        lease.assertOwned();owned=await client.claimLaptop(state.source,state);lease.assertOwned();
        if(owned.cursorFormat!==adapter.cursorFormat || owned.bridgeVersion!==adapter.bridgeVersion || owned.binding!==adapter.binding)throw failure();
        result.progress_before=checkpoint(owned.cursor);
        result.progress_checkpoint=result.progress_before;
        let cursor=owned.cursor,context=owned.proposalContext;const sourceBudget=budget.source(adapter.origins);
        while(sourceBudget.canAdmit()) {
          lease.assertOwned();
          const unit=await budget.timed(signal=>adapter.next({cursor,budget:sourceBudget,signal,context}));
          budget.check();lease.assertOwned();
          if(!unit || typeof unit.complete!=='boolean' || !Object.hasOwn(unit,'proposal'))throw failure();
          // Admission counts are also checked by the server's trusted builder.
          sourceBudget.admit({textBytes:unit.textBytes??0,chunks:unit.chunks??0,statements:[],debt:[]});
          const covered=await client.coverLaptop(state.source,owned,unit.proposal);
          lease.assertOwned();budget.check();
          const sameCursor=adapter.acceptCursor?adapter.acceptCursor(unit.nextCursor,covered.cursor,unit.complete,covered.complete):
            covered.cursor===unit.nextCursor && covered.complete===unit.complete;
          if(sameCursor!==true)throw failure();
          if(covered.outcome==='committed')result.committed++;
          if(['replayed','superseded'].includes(covered.outcome))result.replayed++;
          cursor=covered.cursor;
          context=covered.proposalContext;
          result.progress_checkpoint=checkpoint(cursor);
          if(covered.complete){result.status=covered.waiting?'partial':'complete';break;}
        }
        failed=false;return result;
      } catch(error) {
        if(error.code!=='budget' || !owned)throw error;
        failed=false;
        return result;
      } finally {
        budget.close();
        if(owned)await client.finishLaptop(state.source,owned,{failed});
      }
    }};
}
