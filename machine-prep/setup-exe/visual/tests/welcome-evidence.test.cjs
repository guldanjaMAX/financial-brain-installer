'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const forms = require('../ui/setup-forms.js');
const report = require('../ui/trust-status.json');
const run = '1'.repeat(32);
const initial = {...forms.initial(), boot:{run,readiness:{publisherVerified:false,casaValidated:false}}};
const apply = (state, value, id=run) =>
  forms.reduce(state,{type:'trust-status',run:id,document:JSON.stringify(value)});
const signature = (state,status) => forms.reduce(state,{type:'setup-signature',run,status});
const bundled = apply(initial,report);
const panel = forms.trustPanel;

test('eight dated rows keep pending reviews explicit and do not grant readiness',()=>{
  const signed = signature(bundled,'valid');
  const markup = panel(signed);
  assert.match(markup,/<h3>Verified and tested<\/h3>/);
  assert.equal(markup.match(/tp-green/g).length,8);
  assert.equal(markup.match(/&#9679;/g).length,3);
  assert.deepEqual(report.rows.map(r=>r.id),['apple','microsoft','google','quickbooks','casa','zap','ssl','hsts']);
  for (const row of report.rows) {
    const label = row.id === 'ssl' ? 'SSL Labs test' : row.label;
    for (const text of [label,row.status,row.date,row.evidence]) assert.ok(markup.includes(text),text);
  }
  assert.doesNotMatch(markup,/certified|SOC 2|Unconfirmed|In review/i);
  assert.equal(signed.boot, initial.boot);
  assert.equal(signed.outbox,null);
});

test('remote evidence cannot assert an unsigned or unverified publisher',()=>{
  for (const status of ['unsigned','unverified']) {
    const state=apply(signature(bundled,status),report);
    assert.notEqual(state.trustRows,bundled.trustRows);
    assert.equal(panel(state).match(/tp-green/g).length,7);
    assert.match(panel(state),status==='unsigned'?/Unsigned build/:/Signature unverified/);
    assert.doesNotMatch(panel(state),/Microsoft-verified publisher|Verified and tested/i);
  }
  assert.doesNotMatch(panel(bundled),/Microsoft-verified publisher/);
  assert.equal(forms.reduce(bundled,{type:'setup-signature',run:'2'.repeat(32),status:'valid'}),bundled);
});

test('new site data replaces labels, status, color, date and evidence without changing approvals',()=>{
  const update = structuredClone(report);
  Object.assign(update.rows[2],{label:'Google account',status:'Verified',date:'2026-12-19',color:'green',evidence:'Approval received.'});
  Object.assign(update.rows[6],{label:'SSL Labs test',grade:'B',status:'Grade B',color:'red',evidence:'Rechecked.'});
  const next = apply(signature(bundled,'valid'),update);
  assert.match(panel(next),/Google account.*?Verified.*?2026-12-19 · Approval received\./);
  assert.match(panel(next),/tp-red.*?Grade B/);
  assert.equal(panel(next).match(/tp-green/g).length,7);
  assert.doesNotMatch(panel(next),/Verified and tested/i);
  assert.doesNotMatch(panel(next),/Verification underway/);
  assert.equal(next.boot,bundled.boot);
});

test('a missing or red check stays visible in its slot and clears the all-green heading',()=>{
  const signed = signature(bundled,'valid');
  for (const [i,row] of report.rows.entries()) for (const missing of [false,true]) {
    const update = structuredClone(report);
    if (missing) update.rows.splice(i,1);
    else update.rows[i].color = 'red';
    const next = apply(signed,update);
    assert.notEqual(next.trustRows,signed.trustRows,row.id);
    const markup = panel(next), items = markup.match(/<li>.*?<\/li>/g);
    assert.equal(items.length,8);
    assert.equal(markup.match(/tp-green/g).length,7);
    assert.doesNotMatch(markup,/Verified and tested/i);
    assert.ok(items[i].includes(row.id==='ssl'?'SSL Labs test':row.label));
    assert.match(items[i],missing?/tp-neutral.*Missing/:/tp-red/);
    if (missing) assert.ok(!items[i].includes(row.evidence));
  }
});

test('version 1 accepts the field limits and a neutral SSL downgrade',()=>{
  const update = structuredClone(report);
  Object.assign(update.rows[0],{label:'x'.repeat(32),status:'y'.repeat(32),evidence:'z'.repeat(320)});
  Object.assign(update.rows[6],{label:'SSL Labs test',color:'neutral',grade:'B',status:'Grade B'});
  const signed = signature(bundled,'valid');
  const next = apply(signed,update);
  assert.notEqual(next.trustRows,signed.trustRows);
  assert.match(panel(next),/tp-neutral.*Grade B/);
  assert.equal(panel(next).match(/tp-green/g).length,7);
  assert.doesNotMatch(panel(next),/Verified and tested/i);
});

test('the 16 KiB limit counts UTF-8 bytes even for otherwise valid reports',()=>{
  const update = structuredClone(report);
  update.rows[0].evidence = 'Reviewed ✓';
  const raw = JSON.stringify(update);
  const full = raw + ' '.repeat(16384 - Buffer.byteLength(raw));
  const receive = document => forms.reduce(bundled,{type:'trust-status',run,document});
  assert.match(panel(receive(full)),/Reviewed ✓/);
  assert.equal(receive(full + ' '),bundled);
});

test('bad or stale updates preserve the complete last known panel',()=>{
  assert.ok(bundled.trustRows);
  const {rows} = report;
  const bad = [{},null,{...report,extra:1},{...report,version:2},{...report,rows:rows.slice(2)},
    {...report,rows:[rows[1],rows[0],...rows.slice(2)]},{...report,rows:[...rows,rows[0]]},
    {...report,rows:[rows[0],...rows.slice(0,6)]},{...report,rows:[null,...rows.slice(2)]}];
  for (const change of [{grade:'B',label:'B',status:'Grade B'},{label:'A'},{status:'Grade A'},{date:null}])
    bad.push({...report,rows:rows.map(r=>r.id==='ssl'?{...r,...change}:r)});
  for (const change of [{id:'google'},{date:'2026-02-31'},{label:'<img>'},{status:'Certified'},{color:'green" onclick="x'},
      {label:'x'.repeat(33)},{status:'x'.repeat(33)},{evidence:'x'.repeat(321)},{grade:'A'},
      {evidence:'SOC 2'},{evidence:'A'.repeat(17000)},{url:'https://example.invalid'}])
    bad.push({...report,rows:[{...rows[0],...change},...rows.slice(1)]});
  for (const value of bad) assert.equal(apply(bundled,value),bundled);
  assert.equal(apply(bundled,report,'2'.repeat(32)),bundled);
  assert.equal(forms.reduce(bundled,{type:'trust-status',run,document:'{' }),bundled);
});
