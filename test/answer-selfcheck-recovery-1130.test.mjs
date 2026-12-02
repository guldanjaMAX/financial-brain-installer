import assert from 'node:assert/strict';
import test from 'node:test';
import { readAnswerSelfcheck, answerSelfcheckLines } from '../operations/answer-selfcheck.mjs';

const green = question => ({ question, pass: true, difference: 'none', confidence: 'High', coverage: 'verified' });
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
