import assert from 'node:assert/strict';
import test from 'node:test';
import { keywordFixture } from './fixtures/keyword-search.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';

// Synthetic only. Native D1, rather than a SQL-string mock, owns all FTS parsing.
test('native keyword questions tolerate punctuation, question framing and bounded hostile input', t => {
  const f = keywordFixture(40);
  t.after(() => f.db.close());
  f.db.exec(`UPDATE chunks SET text='Quokka billing record: active client', title='Quokka billing';
    INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')`);
  f.db.exec('ALTER TABLE documents ADD COLUMN title TEXT; ALTER TABLE documents ADD COLUMN client TEXT; ALTER TABLE documents ADD COLUMN top_folder TEXT; ALTER TABLE documents ADD COLUMN platform TEXT; ALTER TABLE documents ADD COLUMN document_date INTEGER');
  f.db.prepare('UPDATE documents SET title=?').run('Q'+'u'.repeat(70)+' '.repeat(25000));
  const run = nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import { searchKeyword, search } from './worker/src/lib/store-d1.js';
    export default { async test(_, env) {
      await seedDatabase(env);
      let reads=0, errors=0;
      const prepare=env.DB.prepare.bind(env.DB);
      env.DB.prepare=sql=>{const s=prepare(sql); if(!sql.includes('chunks_fts MATCH'))return s;
        assert.ok(new TextEncoder().encode(sql).length<=100000);
        const wrap=s=>({bind:(...args)=>wrap(s.bind(...args)),all:async()=>{
          reads++; try{return await s.all();}catch(e){errors++;throw e;}
        }}); return wrap(s);};
      for(const query of [
        'billing with Quokka',
        'What is going on with billing with Quokka',
        'What is going on with billing with Quokka? Are they still a client?',
        '\\"Quokka\\"? billing*:(active) [client] {record} ! + - / \\\\ @ # $ % & = , . ;',
        'Quokka \u0000? billing',
        Array.from({length:400},(_,i)=>'absent'+i).join(' ')+' Quokka',
      ]) {
        const before=reads;
        const rows=await searchKeyword(env,query,{limit:5});
        assert.ok(reads>before,'the native keyword decision was reached');
        // Very long questions may bound recall, but must still execute safely.
        if(query.length<1000)assert.equal(rows.length,5);
      }
      const longName='Q'+'u'.repeat(70);
      const longResult=await search(env,{query:'billing '+longName,embedding:null,boundThinkText:true});
      assert.equal(longResult.degraded_reason,'embedding-unavailable','long names must not fail the keyword expansion');
      assert.equal(longResult.retrieval_projection_incomplete,true,'oversized metadata name matching was reached');
      const truncated=await search(env,{query:'billing '+Array.from({length:20},(_,i)=>'term'+i).join(' '),embedding:null});
      assert.equal(truncated.retrieval_projection_incomplete,true,'bounded query recall cannot look complete');
      assert.equal(errors,0,'all native keyword reads completed');
      console.log(JSON.stringify({keyword_reads:reads,keyword_errors:errors}));
    }};
  `);
  t.diagnostic(run.output);
  assert.equal(run.status,0,run.output);
});
