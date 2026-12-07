import assert from 'node:assert/strict';
import test from 'node:test';
import { searchKeyword } from '../src/lib/store-d1.js';
import { keywordFixture } from './fixtures/keyword-search.mjs';

test('question framing and unmatched words retain a selective client document under OR/BM25',async t=>{
  const f=keywordFixture(100);t.after(()=>f.db.close());
  f.db.exec(`UPDATE chunks SET text='Monthly billing record' WHERE id<=9;
    UPDATE chunks SET text='Quokka billing record: active client' WHERE id=1;
    INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')`);
  for(const q of ['billing with Quokka','What is going on with billing with Quokka',
    'What is going on with billing with Quokka? Are they still a client?',
    'Unrecordedword Quokka']) {
    const before=f.calls.length;
    const rows=await searchKeyword(f.env,q,{limit:5});
    assert.ok(f.calls.slice(before).some(c=>/chunks_fts MATCH/.test(c.sql)),'real FTS decision reached');
    assert.equal(rows[0]?.chunk_uid,'bulk:0#0','selective client evidence precedes generic billing');
    assert.equal(rows.length,q.startsWith('Unrecordedword')?1:5);
  }
});
