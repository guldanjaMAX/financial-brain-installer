// C10G provisioning fixture. Execute its complete production function; replace
// only provider dispatch, persistence and the metadata wait's injected sleep.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {dirname, resolve, relative} from 'node:path';
import vm from 'node:vm';
import {ensureMetadataIndex, VECTOR_METADATA_INDEXES, chooseDbName, assertAdoptable} from '../../brain.mjs';
import {freshVectorizeIndexName} from '../../operations/vectorize-index-name.mjs';

export async function creationFixture(manifest, provider, {fault, recreatedNameFault,
  recreatedNameAfterCreates = 0, metadataVisibleAfterMs} = {}) {
  const source = readFileSync(new URL('../../brain.mjs', import.meta.url), 'utf8');
  // Include both production create helpers so retries use this same provider.
  const helpers = source.indexOf('async function withWorkersPaid(');
  const named = source.indexOf('function createNamedResource(');
  const start = source.indexOf('export async function cmdProvision(');
  const end = source.indexOf('\nexport ', start + 1);
  assert.ok(helpers >= 0 && helpers < named && named < start && end > start, 'complete provisioning and create helpers found');
  const state = JSON.parse(readFileSync(provider));
  const calls = [], frames = [];
  let injected = false, metadataCreates = 0;
  const persist = () => writeFileSync(provider, JSON.stringify(state));
  const metadataError = call => {
    Object.assign(call, {status:410, code:40027});
    return Object.assign(Error('HTTP 410 / provider 40027'), {status:410, code:40027});
  };
  const context = {resolve, dirname, relative, freshVectorizeIndexName, chooseDbName, assertAdoptable,
    process:{cwd:()=>dirname(manifest)}, VECTOR_METADATA_INDEXES,
    loadManifest:()=>({path:manifest, m:JSON.parse(readFileSync(manifest))}),
    resolveAccount:async()=>({id:'a'.repeat(32), name:'Synthetic account'}),
    saveManifest:async(path, m)=>writeFileSync(path, JSON.stringify(m)),
    r2BucketRequested:()=>false, info:()=>{}, ok:()=>{}, warn:()=>{},
    Fatal:Error, die:message=>{throw Error(message);},
    recoverableVectorizeProvisionRefusal:error=>error,
    d1Query:async()=>({results:[]}),
    ensureMetadataIndex:options=>ensureMetadataIndex({...options, sleep:async()=>{},
      log:()=>{}, warnLog:()=>{}, onFatal:message=>{throw Error(message);}}),
    cf:async(path, options={})=>{
      const method=options.method||'GET', call={path,method}; calls.push(call);
      if(path.endsWith('/d1/database')) {
        const databaseId=state.databaseId||'synthetic-db';
        if(method==='POST') {assert.equal(Boolean(state.database),false);state.database=true;state.created.push('d1');persist();return {uuid:databaseId};}
        return state.database?[{name:'synthetic-brain',uuid:databaseId}]:[];
      }
      if(path.endsWith('/vectorize/v2/indexes')) {
        if(method==='GET') return state.index?[{name:state.indexName||'synthetic-brain',config:{dimensions:768,metric:'cosine'}}]:[];
        assert.equal(Boolean(state.index),false,'no duplicate index creation');
        state.index=true;state.indexName=options.body.name;call.indexName=state.indexName;state.created.push('vectorize');persist();
        if(fault==='create-timeout-committed') throw Object.assign(Error('synthetic lost create reply'),{code:'CREATE_REPLY_LOST'});
        return {name:state.indexName};
      }
      if(path.endsWith('/metadata_index/list')) {
        assert.ok(path.includes(`/indexes/${state.indexName}/`),'metadata targets exact created index');
        const tombstone=(state.deletedIndexes||state.deletedIndexNames||[]).includes(state.indexName);
        if((tombstone && recreatedNameFault && metadataCreates>=recreatedNameAfterCreates) ||
           (tombstone && state.deletedIndexNames) || fault==='metadata-read-410') {
          call.tombstoneReached=tombstone;
          if(recreatedNameFault==='not-ready') return {metadataIndexes:[]};
          throw metadataError(call);
        }
        return {metadataIndexes:metadataVisibleAfterMs===Infinity?[]:state.metadata};
      }
      if(path.endsWith('/metadata_index/create')) {
        metadataCreates++;state.metadata.push(options.body);persist();return {};
      }
      throw Error('UNMODELED_SYNTHETIC_PROVIDER_CALL');
    },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(helpers,end).replace(/^export /m,'')+';this.run=cmdProvision;',context);
  const result={state,calls,frames};
  try {await context.run(manifest,{nextSteps:false,wranglerCommand:()=>{throw Error('HOST_TOOL_FORBIDDEN');}});return result;}
  catch(error) {error.fixture=result;throw error;}
}
