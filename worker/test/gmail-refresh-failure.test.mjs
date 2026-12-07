import test from 'node:test';
import assert from 'node:assert/strict';
import {gmailRefreshFailureCode,gmailProviderFailureCode} from '../src/lib/gmail-refresh-failure.js';
import {sourceReceiptOwnerMessage,normalizeSourceReceiptIssueCode} from '../src/lib/source-receipt.js';

test('cloud Gmail failure codes admit only exact closed values and never provider sentences',()=>{
  for(const raw of [null,undefined,{},'provider detail at a private location',' REMOTE_UNAVAILABLE','remote_unavailable'])
    assert.equal(gmailRefreshFailureCode(raw),'GMAIL_REFRESH_PENDING');
  for(const code of ['GMAIL_REFRESH_WRITE_PENDING','GMAIL_HISTORY_RECONCILIATION_REQUIRED','REMOTE_UNAVAILABLE','RATE_LIMITED']) {
    assert.equal(gmailRefreshFailureCode(code),code);
    assert.equal(normalizeSourceReceiptIssueCode(code),code,'receipt renderer accepts each emitted type');
    assert.doesNotMatch(sourceReceiptOwnerMessage(code),/confidence|\d+%|private location/i);
  }
});

test('cloud Gmail provider categories retain type without accepting arbitrary error text',()=>{
  for(const [result,code] of [
    [{code:'CursorExpired'},'GMAIL_HISTORY_RECONCILIATION_REQUIRED'],
    [{code:'RateLimited'},'RATE_LIMITED'],[{code:'TokenExpired'},'AUTH_EXPIRED'],
    [{code:'Retryable',reason:'provider_unavailable'},'REMOTE_UNAVAILABLE'],
    [{code:'Retryable',reason:'transport_failure'},'NETWORK_UNREACHABLE'],
    [{code:'Retryable',reason:'timeout'},'NETWORK_UNREACHABLE'],
    [{code:'Retryable',reason:'private provider sentence'},'GMAIL_REFRESH_PENDING'],
  ])assert.equal(gmailProviderFailureCode(result),code);
});
