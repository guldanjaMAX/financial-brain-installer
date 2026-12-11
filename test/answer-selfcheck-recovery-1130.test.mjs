import assert from 'node:assert/strict';
import test from 'node:test';
import { readAnswerSelfcheck, answerSelfcheckLines } from '../operations/answer-selfcheck.mjs';

const green = question => ({ question, pass: true, difference: 'none', confidence: 'High', coverage: 'verified' });
test('FINISHOK response body stays readable after finish headers arrive', async () => {
  let headers = 0, bodies = 0;
  const result = await readAnswerSelfcheck({perQuestion: true,
    baseUrl: () => 'https://brain.example.invalid', resolveKey: () => 'synthetic',
    request: async (_url, init) => {
      headers++;
      assert.equal(init.signal.aborted, false);
      const {question} = JSON.parse(init.body);
      return {ok: true, async json() {
        bodies++;
        if (init.signal.aborted) throw new DOMException('The response was aborted', 'AbortError');
        return {protocol: 2, checked_at: '2026-11-30T12:00:00.000Z',
          money: [green(question)], document: question === 1 ? true : null};
      }};
    }});
  assert.equal(headers, 10, 'every question reached the headers');
  assert.equal(bodies, 10, 'every response body was read');
  assert.equal(result.state, 'passed');
});

for (const reason of ['query_timeout', 'query_unavailable', 'oracle_unavailable']) {
  test(`update rechecks a first-call ${reason} and its citation before certifying`, async () => {
    const calls = [], sleeps = [];
    const result = await readAnswerSelfcheck({ baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic',
      perQuestion: true, retryTransient: true, sleep: async ms => { sleeps.push(ms); }, request: async (_url, init) => {
        const body = JSON.parse(init.body); calls.push(body);
        return Response.json({ protocol: 2, checked_at: '2026-11-30T12:00:00.000Z',
          ...(calls.length === 1 ? { document_retryable: true } : {}),
          money: [calls.length === 1 ? { ...green(1), pass: false, confidence: 'unknown', difference: 'unknown', coverage: 'incomplete', reason }
            : green(body.question)], document: body.question === 1 ? calls.length > 1 : null });
      } });
    assert.equal(calls.length, 11, 'the failed first question was actually repeated');
    assert.deepEqual(calls.slice(0, 2).map(body => body.question), [1, 1]);
    assert.equal(calls[1].checked_at, '2026-11-30T12:00:00.000Z', 'the retry keeps the original witness window');
    assert.deepEqual(sleeps, [10000]);
    assert.equal(result.passed, true);
    assert.equal(result.diagnosticDocument, true);
    assert.equal(result.diagnosticReceiptCode, 'CHECK_OK');
    assert.doesNotMatch(result.lines.join(' '), /confidence|High|%|timed out/);
  });
}

for (const [label, change] of [
  ['wrong figure', row => ({ ...row, pass: false, difference: 'small' })],
  ['wrong result keys', row => ({ ...row, pass: false, difference: 'unknown' })],
  ['contradictory mismatch', row => ({ ...row, difference: 'large' })],
  ['missing balance', row => ({ ...row, pass: false, difference: 'unknown', coverage: 'incomplete', reason: 'balance_observation_missing' })],
  ['incomplete snapshot', row => ({ ...row, pass: false, difference: 'unknown', coverage: 'incomplete', reason: 'input_incomplete' })],
  ['reading limit', row => ({ ...row, pass: false, difference: 'unknown', coverage: 'incomplete', reason: 'query_limit' })],
]) test(`a ${label} cannot be erased by a later healthy answer`, async () => {
  const calls = [], sleeps = [], notes = [];
  const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true,
    baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', sleep: async ms => { sleeps.push(ms); },
    recordNote: note => { notes.push(note); return { event_id: 'evt_' + '0'.repeat(32) }; },
    request: async (_url, init) => {
      const { question } = JSON.parse(init.body); calls.push(question);
      return Response.json({ protocol: 2, checked_at: '2026-11-30T12:00:00.000Z',
        money: [question === 1 ? change(green(1)) : green(question)], document: question === 1 ? true : null });
    } });
  assert.deepEqual(calls, [1,2,3,4,5,6,7,8,9,10]);
  assert.deepEqual(sleeps, []);
  assert.equal(result.passed, false);
  assert.ok(notes.length > 0, 'the failed decision reached the local support projection');
  assert.doesNotMatch(result.lines.join(' '), /confidence|High|\d+%/);
});

test('persistent transient checks each get a replay budget and keep the negative citation proof', async () => {
  const calls = [], sleeps = [];
  const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true,
    baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', sleep: async ms => { sleeps.push(ms); },
    request: async (_url, init) => {
      const { question } = JSON.parse(init.body); calls.push(question);
      return Response.json({ protocol: 2, checked_at: '2026-11-30T12:00:00.000Z',
        money: [{ ...green(question), pass: false, difference: 'unknown', coverage: 'incomplete', reason: 'query_timeout' }],
        document: question === 1 ? false : null });
    } });
  assert.deepEqual(calls, Array.from({length:10},(_,i)=>Array(5).fill(i+1)).flat());
  assert.deepEqual(sleeps, Array.from({length:10},()=>[10000,20000,30000,40000]).flat());
  assert.equal(result.passed, false);
  assert.equal(result.diagnosticDocument, false);
  assert.equal(result.state, 'mismatch', 'a definitive negative citation proof is retained even while money reads time out');
  assert.match(result.lines.join(' '), /document check needs an installer review/);
});

for (const transient of [true, false]) test(`a citation-only ${transient ? 'read failure is retried' : 'negative proof stays failed'}`, async () => {
  let citationReads = 0;
  const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true, sleep: async () => {},
    baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', request: async (_url, init) => {
      const { question } = JSON.parse(init.body);
      const document = question === 1 ? ++citationReads > 1 : null;
      return Response.json({ protocol: 2, checked_at: '2026-11-30T12:00:00.000Z', money: [green(question)], document,
        ...(document === false && transient ? { document_retryable: true } : {}) });
    } });
  assert.equal(citationReads, transient ? 2 : 1);
  assert.equal(result.passed, transient);
  assert.equal(result.diagnosticDocument, transient);
});

test('a negative citation proof survives a retry for an unavailable money read', async () => {
  let attempts = 0;
  const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true, sleep: async () => {},
    baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', request: async (_url, init) => {
      const { question } = JSON.parse(init.body);
      const unavailable = question === 1 && ++attempts === 1;
      const money = unavailable ? { ...green(question), pass: false, difference: 'unknown', coverage: 'incomplete',
        reason: 'oracle_unavailable' } : green(question);
      return Response.json({ protocol: 2, checked_at: '2026-11-30T12:00:00.000Z', money: [money],
        document: question === 1 ? !unavailable : null });
    } });
  assert.equal(attempts, 2);
  assert.equal(result.diagnostics[0].status, 'pass');
  assert.equal(result.passed, false);
  assert.equal(result.diagnosticDocument, false);
});

for (const [mode, status, attempts, passed] of [['recovers', 502, 2, true], ['exhausts', 502, 5, false], ['strict', 403, 1, false]]) {
  test(`answer finish HTTP ${status} ${mode}`, async () => {
    let reads = 0;
    const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true, sleep: async () => {},
      baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', request: async (_url, init) => {
        const { question } = JSON.parse(init.body);
        if (question === 1 && (++reads === 1 || !passed)) return new Response(null, { status });
        return Response.json({ protocol: 2, checked_at: '2026-11-30T12:00:00.000Z', money: [green(question)],
          document: question === 1 ? true : null });
      } });
    assert.equal(reads, attempts);
    assert.equal(result.passed, passed);
    assert.equal(result.diagnostics[0].status, passed ? 'pass' : 'not-checked');
    assert.equal(result.diagnostics[0].reason_code, passed ? 'CHECK_OK' : `HTTP_${status}`);
  });
}

test('a wrong figure observed on the retry is still a safety failure', async () => {
  let calls = 0;
  const result = await readAnswerSelfcheck({ retryTransient: true, baseUrl: () => 'https://brain.invalid',
    resolveKey: () => 'synthetic', sleep: async () => {}, request: async () => {
      calls++;
      const money = Array.from({length:10}, (_,i) => green(i+1));
      money[0] = calls === 1 ? { ...money[0], pass: false, difference: 'unknown', coverage: 'incomplete', reason: 'oracle_unavailable' }
        : { ...money[0], pass: false, difference: 'large' };
      return Response.json({ money, document: true });
    } });
  assert.equal(calls, 2);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /installer review/);
});

test('an update replay preserves the clock and rejects a changed witness window', async () => {
  let calls = 0;
  const result = await readAnswerSelfcheck({ perQuestion: true, retryTransient: true, baseUrl: () => 'https://brain.invalid',
    resolveKey: () => 'synthetic', sleep: async () => {}, request: async (_url, init) => {
      const { question } = JSON.parse(init.body); calls++;
      return Response.json({ protocol: 2, checked_at: calls === 1 ? '2026-11-30T12:00:00.000Z' : '2026-11-30T12:00:01.000Z',
        money: [calls === 1 ? { ...green(1), pass: false, difference: 'unknown', coverage: 'incomplete', reason: 'query_timeout' } : green(question)],
        document: question === 1 ? true : null });
    } });
  assert.equal(calls, 11);
  assert.equal(result.passed, false);
  assert.equal(result.diagnosticReceiptCode, 'RECEIPT_INVALID');
});

for (const status of [401, 403, 400]) test(`HTTP ${status} is reached once and never retried`, async () => {
  let calls = 0, sleeps = 0;
  const result = await readAnswerSelfcheck({ retryTransient: true, baseUrl: () => 'https://brain.invalid',
    resolveKey: () => 'synthetic', sleep: async () => { sleeps++; },
    request: async () => { calls++; return new Response('', { status }); } });
  assert.equal(calls, 1); assert.equal(sleeps, 0); assert.equal(result.passed, false);
});

test('the daily deadline cannot be extended by an opted-in update replay', async () => {
  let calls = 0, sleeps = 0;
  const result = await readAnswerSelfcheck({ retryTransient: true, deadlineAt: 5000, now: () => 0,
    baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic', sleep: async () => { sleeps++; },
    request: async () => { calls++; throw Object.assign(new Error(), { name: 'TimeoutError' }); } });
  assert.equal(calls, 1); assert.equal(sleeps, 0); assert.equal(result.passed, false);
});
test('paged owner checks survive one interrupted question and retain all other decisions', async () => {
  const calls = [];
  const result = await readAnswerSelfcheck({ baseUrl: () => 'https://brain.invalid', resolveKey: () => 'synthetic',
    perQuestion: true, request: async (_url, init) => {
      const { question } = JSON.parse(init.body); calls.push(question);
      if (question === 4) throw Object.assign(new Error('synthetic private detail'), { name: 'TimeoutError' });
      return Response.json({ protocol: 2, checked_at:'2026-11-30T12:00:00.000Z',money: [green(question)], document: question === 1 ? true : null });
    } });
  assert.deepEqual(calls, [1,2,3,4,5,6,7,8,9,10]);
  assert.equal(result.passed, false);
  assert.match(result.lines.join(' '), /timed out/i);
  assert.match(result.lines.join(' '), /next daily/i);
  assert.doesNotMatch(JSON.stringify(result), /synthetic private detail/);
});

test('one complete, pinned paged receipt passes and a mismatched clock cannot pass',async()=>{
  for(const corrupt of [false,true]){
    const calls=[];
    const result=await readAnswerSelfcheck({perQuestion:true,baseUrl:()=> 'https://brain.invalid',resolveKey:()=> 'synthetic',
      request:async(_url,init)=>{const body=JSON.parse(init.body);calls.push(body);
        return Response.json({protocol:2,checked_at:corrupt&&body.question===4?'2026-11-29T12:00:00.000Z':'2026-11-30T12:00:00.000Z',
          money:[green(body.question)],document:body.question===1?true:null});}});
    assert.equal(calls.length,10);assert.equal(calls[1].checked_at,'2026-11-30T12:00:00.000Z');
    assert.equal(result.passed,!corrupt);
  }
});

test('the daily deadline saves unattempted checks with a reason instead of overrunning the next source',async()=>{
  let time=0,calls=0;
  const result=await readAnswerSelfcheck({perQuestion:true,deadlineAt:1000,now:()=>time,
    baseUrl:()=> 'https://brain.invalid',resolveKey:()=> 'synthetic',request:async()=>{calls++;time=1001;
      return Response.json({protocol:2,checked_at:'2026-11-30T12:00:00.000Z',money:[green(1)],document:true});}});
  assert.equal(calls,1);assert.equal(result.passed,false);assert.match(result.lines[0],/time budget ended/);
});

test('unreadable saved keys are explained without printing an error or contacting the transport',async()=>{
  let keys=0,calls=0;
  const result=await readAnswerSelfcheck({baseUrl:()=> 'https://brain.invalid',resolveKey:()=>{keys++;throw new Error('synthetic private detail');},
    request:()=>{calls++;assert.fail('transport before key');}});
  assert.equal(keys,1);assert.equal(calls,0);assert.equal(result.passed,false);
  assert.match(result.lines[0],/saved Brain access key/);assert.doesNotMatch(JSON.stringify(result),/synthetic private detail/);
});
test('incomplete default and detailed output give a reason and one next step', () => {
  const receipt = { money: Array.from({length:10}, (_,i) => green(i+1)), document:true };
  Object.assign(receipt.money[3], {pass:false,difference:'unknown',coverage:'incomplete',reason:'balance_observation_missing'});
  for (const details of [false,true]) {
    const lines = answerSelfcheckLines(receipt, {details});
    assert.match(lines.join(' '), /dated balance/i);
    assert.match(lines.join(' '), /add|confirm/i);
  }
});

test('paged checks resolve a protected key once and a missing key cannot cause repeated prompts',async()=>{
  for(const missing of [false,true]){
    let keys=0,calls=0;
    const result=await readAnswerSelfcheck({perQuestion:true,baseUrl:()=> 'https://brain.invalid',resolveKey:()=>{keys++;return missing?null:'synthetic';},
      request:async(_url,init)=>{calls++;const {question}=JSON.parse(init.body);return Response.json({protocol:2,
        checked_at:'2026-11-30T12:00:00.000Z',money:[green(question)],document:question===1?true:null});}});
    assert.equal(keys,1);assert.equal(calls,missing?0:10);assert.equal(result.passed,!missing);
  }
});

test('a reached service failure or unreadable JSON explains the response problem without blaming connectivity',async()=>{
  for(const [response,words] of [[()=>new Response('synthetic private body',{status:503}),/answer-check service is unavailable/],
    [()=>new Response('synthetic private body',{status:200}),/complete answer-check receipt/]]){
    let calls=0;
    const result=await readAnswerSelfcheck({baseUrl:()=> 'https://brain.invalid',resolveKey:()=> 'synthetic',
      request:async()=>{calls++;return response();}});
    assert.equal(calls,1);assert.equal(result.passed,false);assert.match(result.lines[0],words);
    assert.doesNotMatch(result.lines[0],/could not reach|synthetic private body/);
  }
});
