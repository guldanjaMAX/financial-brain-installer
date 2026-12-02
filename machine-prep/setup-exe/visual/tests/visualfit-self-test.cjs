'use strict';
// Offline probes of production sizing arithmetic and the real page adapter.
// These checks do not claim to measure CSS geometry; MAIN owns rendered checks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('startup converts logical extents once, caps to 90%, and respects the existing minimum', () => {
  const host = read('source/setup-exe/VisualHost.cs');
  // When replayed against the shipped source, reach its actual constructor
  // arithmetic and reproduce the undersized 150% window before checking the fix.
  const oldSize = host.match(/Size = new Size\((Math.Min\(work.Width, \d+\)), (Math.Min\(work.Height, \d+\))\);/);
  if (oldSize) {
    const physical = new Function('work', `return [${oldSize[1]},${oldSize[2]}]`
      .replace(/Math.Min/g,'Math.min'))({Width:4096,Height:2100});
    assert.equal(physical[0]/1.5,1120,'reached shipped size decision: width must remain 1120 logical at 150%');
  }
  assert.match(host, /AutoScaleMode = AutoScaleMode.None;/, 'explicit sizing must not be scaled twice');
  const body = host.match(/internal static int InitialExtent\(int available, int preferred, int minimum, double scale\)\s*\{([^}]+)\}/)?.[1];
  assert.ok(body, 'reached production extent calculation');
  const extent = new Function('available', 'preferred', 'minimum', 'scale', body
    .replace(/\bint (\w+) =/g, 'let $1 =').replace(/\(int\)/g, '')
    .replace(/Math.Round/g, 'Math.round').replace(/Math.Floor/g, 'Math.floor')
    .replace(/Math.Min/g, 'Math.min').replace(/Math.Max/g, 'Math.max'));
  let reached = 0;
  for (const scale of [1, 1.25, 1.5, 2, 3]) {
    for (const [available, preferred, minimum] of [[4096,1120,380],[2100,800,460],
      [1024,1120,380],[720,800,460],[320,1120,380],[400,800,460]]) {
      const result = extent(available, preferred, minimum, scale); reached++;
      const lower = Math.min(available, Math.round(minimum * scale));
      assert.equal(result, Math.max(lower, Math.min(Math.floor(available * .9), Math.round(preferred * scale))));
      assert.ok(result >= lower && result <= available);
    }
  }
  assert.equal(reached, 30, 'all DPI/work-area decisions reached');
  assert.equal(extent(4096,1120,380,1.5),1680, '150% display gets 1120 logical pixels');
  assert.match(host, /GetDpiForWindow\(Handle\) \/ 96d/);
  assert.match(host, /Screen.FromHandle\(Handle\).WorkingArea/);
  assert.match(host, /work.X \+ \(work.Width - width\) \/ 2/);
  assert.match(host, /work.Y \+ \(work.Height - height\) \/ 2/);
  assert.match(host, /if \(fixtureOnly\) return;/, 'fixture viewport resizing stays independent');
  assert.match(host, /web.ZoomFactor = fixtureOnly \? 96d \/ GetDpiForWindow\(Handle\) : 1d;/);
});

test('live screen transitions focus the real heading without scrolling the header away', () => {
  const app = require(path.join(root, 'ui/app.js'));
  const forms = require(path.join(root, 'ui/setup-forms.js'));
  const flow = JSON.parse(read('ui/flow.json'));
  const nodes = new Map(), focuses = [], sent = []; let receive;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, {innerHTML:'', textContent:'', hidden:true,
      focus(options) { focuses.push({id, options}); }, addEventListener(){},
      querySelector(){return null;}, querySelectorAll(){return [];}});
    return nodes.get(id);
  };
  const scrollingElement={scrollTop:200};
  app.bindPage({document:{getElementById:get,addEventListener(){},scrollingElement},forms,
    webview:{addEventListener(type, fn){receive=fn;},postMessage(value){sent.push(value);}},
    crypto:{},clock:()=>1000,interval(){},FormData:Map});
  receive({data:{type:'boot',flow,run:'1'.repeat(32),build:'offline-visualfit',catalog:'2'.repeat(64),
    catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},allowedOperations:[],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,
      helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Fixture costs']}}});
  assert.equal(sent[0].type, 'ui-ready', 'real live boot reached');
  assert.match(get('screen').innerHTML, /id="screen-title"/);
  const headings = focuses.filter(item => item.id === 'screen-title');
  assert.ok(headings.length > 0, 'heading focus decision reached');
  for (const item of headings) assert.deepEqual(item.options, {preventScroll:true});
  assert.equal(scrollingElement.scrollTop,0,'new screen restores the complete header after a long form');
});

test('work and finish have readable cards, natural page flow, and a shrinkable phase grid', () => {
  const css = read('ui/app.css');
  const work = css.match(/\.work-page h1 \{([^}]+)\}/)?.[1];
  assert.ok(work, 'reached working heading rule');
  assert.match(work, /font-size: 40px/);
  assert.match(css, /\.work-page, \.finish-page \{[^}]*padding: 24px 28px/s);
  assert.match(css, /\.work-task \{[^}]*color: #344054/s);
  assert.match(css, /\.setup-progress \{[^}]*grid-template-columns: minmax\(0, 1fr\);/s);
  assert.match(css, /\.phases \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/s);
  assert.doesNotMatch(css, /(?:overflow(?:-y|-block)?):\s*(?:auto|scroll)/,
    'working/finish content must stay in the document scroll flow');
  assert.deepEqual(require('./check-font-sizes.cjs').check(root).findings, []);
  const forms = require(path.join(root, 'ui/setup-forms.js'));
  const flow = JSON.parse(read('ui/flow.json'));
  const run='1'.repeat(32), operation='2'.repeat(32);
  const initial=forms.reduce(forms.initial(), {type:'boot',run,build:'fixture',catalog:'3'.repeat(64),
    catalogue:{promptKeys:['setup.welcome'],disclosures:[],doctorStates:[],reasons:[]},
    allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,
      helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Fixture costs']}});
  const state=forms.reduce(initial,{type:'installation-finish',run,operation,hostname:'brain.example.invalid',
    files:'loading',connection:'loading',answerReceipt:null});
  assert.equal(forms.viewKey(state),'finish', 'real finish decision reached');
  const html=forms.render(state,flow.solo);
  assert.match(html, /class="finish-page"/);
  assert.match(html, /Still to do|Open my Brain/);
});
