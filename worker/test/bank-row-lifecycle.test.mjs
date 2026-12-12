import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

function harness(receipt) {
  const slots=[],effects=[],calls=[]; let cursor=0,statusReads=0;
  const initial={item_ref:'fixture-current',institution_label:'Fixture Bank',status:'connected',health:{state:'healthy',last_successful_sync_at:'2026-11-28T11:00:00Z'}};
  const hooks={
    useState(initial){const slot=cursor++;if(!(slot in slots))slots[slot]=typeof initial==='function'?initial():initial;return [slots[slot],value=>{slots[slot]=typeof value==='function'?value(slots[slot]):value;}];},
    useRef(initial){const slot=cursor++;return slots[slot]??(slots[slot]={current:initial});},
    useCallback(callback){return callback;},useEffect(callback){if(!effects.length)effects.push(callback);},
  };
  class ApiError extends Error {}
  const api={ApiError,
    apiGet:async(path)=>{calls.push(['GET',path]);if(path.endsWith('/accounts'))return {accounts:[]};statusReads++;return {configured:true,connections:statusReads===1?[initial]:[]};},
    api:async(path,body)=>{calls.push(['POST',path,body]);return receipt;},
  };
  const inventoryModule={exports:{}};
  const inventorySource=readFileSync(new URL('../../frontend/src/lib/bank-inventory.ts',import.meta.url),'utf8');
  runInNewContext(transformSync(inventorySource,{loader:'ts',format:'cjs'}).code,{
    module:inventoryModule,exports:inventoryModule.exports,Date,
    require:name=>{assert.equal(name,'./api');return api;},
  });
  const module={exports:{}};
  const source=readFileSync(new URL('../../frontend/src/components/Banks.tsx',import.meta.url),'utf8');
  const deps={react:hooks,'../lib/api':api,'../lib/bank-inventory':inventoryModule.exports,'../lib/bank-outcome':{bankRowOutcome:()=> 'CURRENT'},'./BankConnectionRow':{BANK_BUTTON:'button',BankConnectionRow:'bank-row',BankAccountDetails:'account-details',CompleteSync:'complete-sync'}};
  runInNewContext(transformSync(source,{loader:'tsx',format:'cjs',jsx:'transform'}).code,{
    module,exports:module.exports,AbortController,Date,
    React:{createElement:(tag,props,...children)=>({tag,props:{...props,children}})},
    require:name=>{assert.ok(Object.hasOwn(deps,name),`unexpected dependency ${name}`);return deps[name];},
  });
  const render=()=>{cursor=0;return module.exports.Banks({});};
  return {render,effects,calls,async settle(){for(let i=0;i<20;i++)await Promise.resolve();}};
}
for (const [label,receipt,retained] of [
  ['confirmed',{ok:true,history_kept:true,revoked_at_provider:true,revocation_state:'confirmed'},true],
  ['pending',{ok:true,history_kept:true,revocation_state:'pending'},false],
  ['unconfirmed',{ok:false},false],
]) test(`disconnect ${label} retains only proved local removal`,async()=>{
  const h=harness(receipt);h.render();h.effects[0]();await h.settle();
  const loaded=h.render();assert.equal(loaded.props.readState,'ready');assert.equal(loaded.props.banks.connections.length,1,'real loaded connection reached');
  await loaded.props.onDisconnect('fixture-current');await h.settle();
  assert.equal(h.calls.filter(([verb])=>verb==='POST').length,1,'real disconnect decision reached exactly once');
  const final=h.render();const removed=final.props.banks.connections.find(bank=>bank.item_ref==='fixture-current'&&bank.status==='removed');
  assert.equal(Boolean(removed),retained);
  assert.ok(h.calls.filter(([verb,path])=>verb==='GET'&&path.endsWith('/status')).length>=2,'status readback reached');
});
