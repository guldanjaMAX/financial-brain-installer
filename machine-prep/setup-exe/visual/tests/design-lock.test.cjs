'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const forms = require('../ui/setup-forms.js');
const flow = require('../ui/flow.json');
const trust = require('../ui/trust-status.json');

const run = 'a'.repeat(32), lease = 'b'.repeat(32), request = 'c'.repeat(32);
const scopeDigest = '1'.repeat(64), costRevision = '2'.repeat(64);
const boot = {type:'boot', run, build:'fixture', catalog:'3'.repeat(64),
  catalogue:{promptKeys:['setup.welcome','choices.review'], doctorStates:[], reasons:[],
    disclosures:[{digest:scopeDigest,text:'Reviewed install scope'},{digest:costRevision,text:'Reviewed usage charges'}]},
  readiness:{publisherVerified:false, insuranceVerified:false, technicalReview:null,
    helpNoteVersion:1, certificateNoteVersion:null, welcomeCosts:['Workers Paid required']}, allowedOperations:[]};

function open() {
  let state = forms.reduce(forms.initial(),boot);
  const send = message => {
    state = forms.reduce(state,message);
    assert.equal(state.fault,null);
    return state.outbox;
  };
  const wire = (type,fields) => send({v:2,run,lease,type,...fields});
  const act = (action,fields={}) => send(forms.actionMessage(state,action,new Map(Object.entries(fields)),request));
  const ask = (key,context,revision=1) => wire('prompt',{key,context,revision,seq:state.nextSeq,
    request:String(state.nextSeq).padStart(32,'0'),binding:'4'.repeat(64)});
  const accept = () => {
    const {seq,request} = state.pending;
    wire('consumed',{seq,request,outcome:'accepted'});
    wire('lease-ready',{nextSeq:seq+1});
  };
  const review = frame => {
    assert.equal(frame.type,'collect');
    assert.equal(state.approvedChoices,null);
    ask('choices.review',{scopeDigest,costRevision,choices:frame.choices},frame.revision);
  };
  wire('hello-ack',{build:boot.build,catalog:boot.catalog,nextSeq:1});
  ask('setup.welcome',{scopeDigest});
  const start = () => {
    assert.equal(act('approve',{intent:'first_brain'}).action,'approve');
    accept();
  };
  return {send,act,accept,review,start,render:()=>forms.render(state,flow.solo),get state(){return state}};
}

test('Welcome uses the short trust copy without setting readiness or granting certificate requests',()=>{
  const d=open();
  d.send({type:'trust-status',run,document:JSON.stringify(trust)});
  d.send({type:'setup-signature',run,status:'valid'});
  const html=d.render();
  assert.equal(html.match(/✓ Certified/g).length,4);
  assert.equal(html.match(/✓ Done/g).length,5);
  assert.match(html,/CERTIFIED.*\$1M cyber insurance/s);
  assert.match(html,/Moving or adding a Brain\?/);
  assert.doesNotMatch(html,/underway|graphic wsmall|first 8 minutes|Show me/);
  assert.match(html,/<template data-step-help><details[^>]*><summary>Before you start/);
  assert.equal(d.state.boot.readiness.insuranceVerified,false);
  d.act('certificate');
  assert.equal(d.state.help,null);
  d.send({type:'setup-signature',run,status:'unsigned'});
  assert.match(d.render(),/Unsigned build/);
  assert.equal(d.act('approve',{intent:'existing_new_computer'}),null);
  assert.equal(d.state.ownerPage,'route');
  assert.equal(d.state.pending.key,'setup.welcome');
});

test('Folder requires a current native selection or explicit deferral before Review',()=>{
  const d=open();
  d.start();
  assert.match(d.render(),/Use Documents/);
  const frame=d.act('use-folder');
  assert.deepEqual(frame,{type:'folder-browse',request,revision:1,shortcut:'Documents'});
  const result={type:'folder-result',run,request,revision:1,selectionId:'e'.repeat(32),label:'Invoices',outcome:'selected'};
  assert.equal(d.send({...result,revision:2}),null);
  assert.equal(d.state.selectedFolder,null);
  assert.equal(d.send({...result,outcome:'cancelled',selectionId:null,label:null}),null);
  assert.equal(d.state.collection.submitted,null);
  assert.equal(d.act('location-Desktop'),null);
  assert.equal(d.act('use-folder').shortcut,'Desktop');
  const collected=d.send(result);
  assert.deepEqual(collected.choices.folderSelection,{mode:'selected',selectionId:result.selectionId});
  d.review(collected);
  assert.match(d.render(),/Invoices and its subfolders/);
  assert.equal(d.state.sent,false);
});

test('All five Change controls renew the review without approving it or changing other fields',()=>{
  const d=open();
  d.start();
  let frame=d.act('skip-files');
  assert.equal(frame.choices.slug,'brain-cccccccccc');
  assert.equal(frame.choices.ocr,false);
  assert.equal(frame.choices.answerModel,'paid-requested');
  d.review(frame);
  for (const [step,field,value] of [[0,'displayName','Sample'],[1,'slug','new-web'],[2,'answerModel','built-in'],[3,'ocr',true],[4,'folderSelection',{mode:'skip'}]]) {
    const html=d.render();
    assert.equal(html.match(/>Change<\/button>/g).length,5);
    assert.match(html,/Check and create.*Reviewed install scope.*Reviewed usage charges.*Create my Brain/s);
    const edit=d.act('change-'+step);
    assert.equal(edit.action,'edit');
    assert.equal(edit.revision,frame.revision);
    assert.equal(edit.value,null);
    d.accept();
    assert.equal(d.state.collection.step,step);
    if (step===1) {
      assert.equal(d.act('decision-next',{slug:'bad value'}),null);
      assert.equal(d.state.error,'slug');
    }
    const next=step===4?d.act('skip-files'):d.act('decision-next',{[field]:String(value)});
    assert.deepEqual(next.choices,{...frame.choices,revision:frame.revision+1,[field]:value});
    d.review(next);
    frame=next;
  }
  assert.doesNotMatch(d.render(),/\$18/);
  assert.match(d.render(),/extra per page/);
  assert.equal(d.act('approve').action,'approve');
  assert.equal(d.state.approvedChoices,null);
  d.accept();
  assert.deepEqual(d.state.approvedChoices,frame.choices);
});

test('Back from a Change editor resubmits only the last reviewed values for fresh consent',()=>{
  const d=open();
  d.start();
  const first=d.act('skip-files');
  d.review(first);
  d.act('change-0');
  d.accept();
  const second=d.act('decision-back',{displayName:'Do not save'});
  assert.deepEqual(second.choices,{...first.choices,revision:2});
  d.review(second);
  d.act('change-4');
  d.accept();
  d.act('location-Downloads');
  d.review(d.act('folder-back'));
  assert.deepEqual(d.state.pending.context.choices,{...first.choices,revision:3});
});
