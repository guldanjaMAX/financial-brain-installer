import test from 'node:test';
import assert from 'node:assert/strict';
import {ownerSourceStatus} from '../worker/src/lib/owner-source-status.js';
import {ownerSourceRows} from '../operations/owner-checklist.mjs';
const now=Date.UTC(2026,0,1);
for(const [kind,noun] of [['imessage','conversations'],['calendar','events'],['microsoft','files']]){
  test(kind+' reports the count from a ready receipt and leaves reconnect prompts intact',()=>{
    const source={kind,state:'stale',source_status:'ready',expected_every_days:1,...(kind==='microsoft'?
      {docs_withheld:3,withheld_reasons:{microsoft_file_unreadable_file:3},last_attempt_refused:3,failed_documents:0}:
      {failed_documents:3,last_attempt_refused:0})};
    const result=ownerSourceStatus(source,{now});
    assert.equal(result.tier,'catching_up');
    assert.match(result.sentence,new RegExp('3 .*'+noun+'.*yet'));
    assert.equal(ownerSourceStatus({...source,issue_code:'AUTH_EXPIRED'},{now}).tier,'needs_you');
  });
}

test('one owner line per source, including overlapping retry counts and a sign-in problem',()=>{
  for (const kind of ['calendar','microsoft','gmail','zoom','imessage','whatsapp']) {
    const item = {kind,name:kind,state:'stale',source_status:'ready',expected_every_days:1,
      ...(['gmail','calendar','microsoft'].includes(kind) && {item_retries:2}),
      ...(kind==='zoom' && {unidentified:2}),
      ...(['calendar','imessage','whatsapp'].includes(kind) && {failed_documents:2,source_status:'error'})};
    const lines=ownerSourceRows([item],{now});
    assert.equal(lines.length,1);
    assert.equal(lines[0].match(/could not/g)?.length,1,lines[0]);
    const fixed={...item,state:'ok',source_status:'ready',failed_documents:0,item_retries:0,unidentified:0};
    assert.doesNotMatch(ownerSourceRows([fixed],{now}).join(' '),/could not|try again|check again/);
    const auth=ownerSourceRows([{...item,issue_code:'AUTH_EXPIRED'}],{now});
    assert.equal(auth.length,1);
    assert.match(auth[0],/sign in|reconnect/i);
  }
});
