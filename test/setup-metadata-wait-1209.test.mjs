import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {creationFixture} from './helpers/setup-creation-fixture.mjs';
import {setupCreationStopped} from '../operations/setup-creation.mjs';
import '../machine-prep/setup-exe/visual/tests/metawait1209.test.cjs';
import {ensureVectorizeMetadataIndexes, METADATA_INDEX_WAIT_MS} from '../operations/vectorize-metadata-wait.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'metadata-wait-'));
after(() => rmSync(scratch, {recursive:true, force:true}));
let sequence = 0;
function fixture() {
  const manifest = join(scratch, `manifest-${sequence}.json`), provider = join(scratch, `provider-${sequence++}.json`);
  writeFileSync(manifest, JSON.stringify({client:{slug:'synthetic',display_name:'Synthetic'},
    brain:{worker_name:'synthetic-brain',domain:'synthetic.example.invalid'},
    infrastructure:{cloudflare:{account_id:'a'.repeat(32),d1_database_name:'synthetic-brain',storage:'d1'}}}));
  writeFileSync(provider, JSON.stringify({created:[],metadata:[]}));
  return {manifest,provider};
}
const metadataReads = result => result.calls.filter(c => c.path.endsWith('/metadata_index/list'));
const metadataWrites = result => result.calls.filter(c => c.method === 'POST' && c.path.endsWith('/metadata_index/create'));

for (const seconds of [0,120,540]) test(`real Setup enqueues all six before shared activation readback at ${seconds}s`, async () => {
  const f = fixture();
  const result = await creationFixture(f.manifest,f.provider,{metadataVisibleAfterMs:seconds*1000,requireSharedMetadataPoll:true});
  assert.deepEqual(result.state.created,['d1','vectorize','worker']);
  assert.equal(metadataWrites(result).length,6,'all six create decisions reached');
  const reads = metadataReads(result);
  assert.equal(reads[0].requested,0,'initial active inventory reached');
  assert.ok(reads.slice(1).every(c => c.requested === 6),'one inventory per shared poll');
  assert.equal(reads.at(-1).elapsed,seconds*1000);
  assert.equal(reads.length,2+seconds/3);
  assert.equal(result.progress.length,seconds/30);
  for (const [index,entry] of result.progress.entries()) {
    assert.equal(entry.elapsed,(index+1)*30000);
    assert.match(entry.line,/^Cloudflare is still preparing search filters, [0-6] of 6 ready, this can take a few minutes$/);
  }
});

test('never-visible filters stop resumably at ten minutes; rerun adopts saved resources and finishes', async () => {
  const f = fixture(); let stopped;
  await assert.rejects(creationFixture(f.manifest,f.provider,{metadataVisibleAfterMs:Infinity,requireSharedMetadataPoll:true}), error => {
    stopped = error.fixture;
    assert.equal(error.code,'SETUP_METADATA_INDEX_WAIT');
    assert.equal(error.reason,'metadata-index-wait');
    assert.equal(setupCreationStopped(error),true);
    assert.deepEqual(stopped.state.created,['d1','vectorize'],'real creation boundary reached');
    assert.equal(metadataWrites(stopped).length,6);
    assert.equal(metadataReads(stopped).at(-1).elapsed,600000);
    assert.equal(stopped.waits.reduce((a,b)=>a+b,0),600000);
    assert.doesNotMatch(error.message,/engine.exited|permanently broken|synthetic|private/);
    assert.match(error.message,/saved progress|saved resources/i);
    return true;
  });
  const saved = readFileSync(f.manifest,'utf8');
  const result = await creationFixture(f.manifest,f.provider);
  assert.equal(metadataWrites(result).length,0,'already active metadata indexes skipped');
  assert.equal(result.calls.filter(c=>c.method==='POST' && /(?:database|indexes)$/.test(c.path)).length,0,'named resources adopted without another create');
  assert.deepEqual(result.state.created,['d1','vectorize','worker']);
  assert.equal(JSON.parse(saved).infrastructure.cloudflare.vectorize_index,'synthetic-brain');
});

test('partial active inventory skips existing filters and progress counts exact current readiness', async () => {
  const indexes = Array.from({length:6},(_,i)=>({propertyName:`filter-${i}`,indexType:'string'}));
  let elapsed=0, reads=0; const requested=[],progress=[];
  await ensureVectorizeMetadataIndexes({indexes,now:()=>elapsed,sleep:async ms=>{elapsed+=ms;},
    list:async()=>{reads++;return indexes.slice(0,elapsed<30000?2:elapsed<60000?4:6);},
    request:async index=>requested.push(index),log:line=>progress.push(line)});
  assert.deepEqual(requested,indexes.slice(2));
  assert.equal(reads,22,'initial list plus one shared read every three seconds');
  assert.deepEqual(progress,[
    'Cloudflare is still preparing search filters, 4 of 6 ready, this can take a few minutes',
    'Cloudflare is still preparing search filters, 6 of 6 ready, this can take a few minutes',
  ]);
});

test('readback cannot combine incomplete inventories or certify a wrong metadata type', async () => {
  const indexes=Array.from({length:6},(_,i)=>({propertyName:`filter-${i}`,indexType:'string'}));
  let elapsed=0,reads=0,requests=0;
  await assert.rejects(ensureVectorizeMetadataIndexes({indexes,now:()=>elapsed,sleep:async ms=>{elapsed+=ms;},log:()=>{},
    list:async()=>{reads++; return indexes.map((row,i)=>({...row,indexType:i===reads%6?'number':'string'}));},
    request:async()=>{requests++;}}),error=>error.code==='SETUP_METADATA_INDEX_WAIT');
  assert.equal(elapsed,METADATA_INDEX_WAIT_MS);
  assert.ok(reads>100 && requests===1,'actual list and missing-type request reached');
});

test('temporary activation read errors stay within the shared budget and never expose response text', async () => {
  const indexes=[{propertyName:'filter',indexType:'string'}];
  let elapsed=0,reads=0,requests=0;
  await assert.rejects(ensureVectorizeMetadataIndexes({indexes,now:()=>elapsed,sleep:async ms=>{elapsed+=ms;},log:()=>{},
    list:async()=>{reads++;throw new Error('SYNTHETIC_PRIVATE_RESPONSE');},request:async()=>{requests++;}}),error=>{
      assert.equal(error.code,'SETUP_METADATA_INDEX_WAIT');assert.doesNotMatch(error.message,/SYNTHETIC_PRIVATE/);return true;
    });
  assert.equal(requests,1);assert.equal(reads,202);assert.equal(elapsed,600000);
});

test('malformed activation inventories remain unverified until a complete typed inventory arrives', async () => {
  const indexes=[{propertyName:'filter',indexType:'string'}];
  let elapsed=0,reads=0,requests=0;
  await ensureVectorizeMetadataIndexes({indexes,now:()=>elapsed,sleep:async ms=>{elapsed+=ms;},log:()=>{},
    list:async()=>[null,{},[null],indexes][Math.min(reads++,3)],request:async()=>{requests++;}});
  assert.equal(requests,1);assert.equal(reads,4);assert.equal(elapsed,6000);
});
