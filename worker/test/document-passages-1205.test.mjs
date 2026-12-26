import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProductFixture, QA_ROOT } from './product-contract-fixture.mjs';

const root = resolve(process.env.PRODUCT_CONTRACT_ROOT || QA_ROOT);
const baseline = root !== QA_ROOT;
const { answerResponseContractDiagnostic } = await import(pathToFileURL(resolve(root, 'acceptance.mjs')).href);
const NOW = '2026-12-04T18:20:00.000Z';

// Fictitious facts in connector-shaped records. Each row identifies the
// original clause, the expected owner answer, and surrounding document text.
const corpus = {
  gmail: [
    ['Cinder workshop', 'Who will send the Cinder workshop agenda?', 'Amina Vale will dispatch the Cinder workshop agenda', 'Amina Vale will send the Cinder workshop agenda', 'The room has a projector. Attendees can use the east entrance.'],
    ['Mallow pickup', 'When is the Mallow pickup scheduled in the email?', 'The Mallow pickup has been scheduled for December 18, 2026', 'The Mallow pickup is scheduled for December 18, 2026', 'The boxes are at the side gate. Reception has the driver details.'],
    ['Kestrel onboarding', 'Who will supply the Kestrel onboarding packets?', 'Inez Brook will provide the Kestrel onboarding packets', 'Inez Brook will supply the Kestrel onboarding packets', 'The packets have a cover sheet. The help desk has a copy of the welcome letter.'],
    ['Harbor access', 'Who handles visitor badges in the Harbor access email?', 'Miro Ashe has responsibility for Harbor visitor badges', 'Miro Ashe is responsible for Harbor visitor badges', 'Badges are in the lobby. The building desk opens at 7:30 a.m.'],
    ['Rook delivery', 'What does the Rook delivery email say about the delivery start?', 'The Rook delivery window begins on December 16, 2026', 'The Rook delivery window starts on December 16, 2026', 'The loading dock is on Frost Lane. The delivery crew has the gate instructions.'],
    ['Alder archive', 'What end date did the Alder archive email give?', 'The Alder archive review concludes on December 22, 2026', 'The Alder archive review ends on December 22, 2026', 'The index is in a shared folder. The cover memo lists the archive categories.'],
    ['Sorrel briefing', 'What date is written for the Sorrel briefing?', 'The Sorrel briefing is scheduled for December 17, 2026', 'The Sorrel briefing has been scheduled for December 17, 2026', 'The briefing packet is at reception. A visitor code is in the calendar invite.'],
    ['Rowan package', 'Who will send the Rowan package tracking link?', 'Dalia Moss will send the Rowan package tracking link', 'Dalia Moss will dispatch the Rowan package tracking link', 'The carrier is Jetty Freight. The cartons have orange labels.'],
    ['Fern cleanup', 'Who will supply the Fern cleanup checklists?', 'Oren Finch will supply the Fern cleanup checklists', 'Oren Finch will provide the Fern cleanup checklists', 'The recycling bins are outside the smaller building. The supplies cabinet has gloves.'],
    ['Oak survey', 'Who is responsible for the Oak survey invitations?', 'Rhea Birch is responsible for the Oak survey invitations', 'Rhea Birch has responsibility for the Oak survey invitations', 'The list is alphabetized. The survey link opens the orientation screen.'],
    ['Spruce preorder', 'What start date does the Spruce preorder email state?', 'The Spruce preorder begins on December 11, 2026', 'The Spruce preorder starts on December 11, 2026', 'The catalog has a product photo. The order page has a section for pickup details.'],
    ['Mica shipment', 'Who will send the Mica shipment labels?', 'Niko Pine will dispatch the Mica shipment labels', 'Niko Pine will send the Mica shipment labels', 'The containers have seal numbers. The manifest is available as a PDF.'],
  ],
  invoice: [
    ['Reed INV-4601', 'What invoice total appears on Reed INV-4601?', 'Invoice total: USD 1,294.35', 'The invoice total is USD 1,294.35', 'Courier services for November. Subtotal: USD 1,240.00. Tax: USD 54.35.'],
    ['Dune INV-4602', 'What due date is printed on Dune INV-4602?', 'Due date: December 21, 2026', 'The due date is December 21, 2026', 'Annual equipment inspection. Invoice total: USD 668.11. Use the remittance portal.'],
    ['Flint INV-4603', 'What balance due appears on Flint INV-4603?', 'Balance due: USD 1,011.40', 'The balance due is USD 1,011.40', 'Packaging supplies for the west depot. Invoice total: USD 1,511.40. Deposit received: USD 500.00.'],
    ['Quill INV-4604', 'What invoice amount appears on Quill INV-4604?', 'Invoice amount: EUR 2,404.72', 'The invoice amount is EUR 2,404.72', 'Localization services for the storefront. Payment reference is INV-4604. Electronic transfer details are on page 2.'],
    ['Plover INV-4605', 'What total due appears on Plover INV-4605?', 'Total due: GBP 793.24', 'The total due is GBP 793.24', 'Window cleaning for the main office. VAT: GBP 132.21. Remit using the order reference.'],
    ['Loam INV-4606', 'What date is written for the Loam INV-4606 payment deadline?', 'Invoice INV-4606 has a due date of December 29, 2026', 'Invoice INV-4606 is due on December 29, 2026', 'The bill covers printing the sign boards. Invoice total: USD 1,900.80.'],
    ['Cove INV-4607', 'What invoice total is listed on Cove INV-4607?', 'The charges on the Cove invoice total CAD 3,860.04', 'The charges on the Cove invoice come to CAD 3,860.04', 'Electrical materials delivered to the south yard. The dispatch notice carries the packing count.'],
    ['Pebble INV-4608', 'What due date is printed on Pebble INV-4608?', 'Due date: 2026-12-30', 'The due date is 2026-12-30', 'Floor mats and entry supplies. Invoice total: USD 199.52. Reference 5508 appears on the packing slip.'],
    ['Firth INV-4609', 'What invoice amount appears on Firth INV-4609?', 'Invoice amount: $75.09', 'The invoice amount is $75.09', 'Emergency courier pickup. Invoice period: November 2026. The delivery receipt is attached.'],
    ['Meadow INV-4610', 'What balance due is written on Meadow INV-4610?', 'Balance due: $2,450.37', 'The balance due is $2,450.37', 'Replacement lighting fixtures. Credit applied: $200.00. Invoice total: $2,650.37.'],
    ['Pumice INV-4611', 'What invoice amount appears on Pumice INV-4611?', 'Invoice amount: USD 88.07', 'The invoice amount is USD 88.07', 'First aid supplies. The front desk has the packing list. Use INV-4611 as the payment reference.'],
    ['Bracken INV-4612', 'What due date appears on Bracken INV-4612?', 'Due date: December 23, 2026', 'The due date is December 23, 2026', 'The invoice covers backup batteries. Total due: USD 779.90. The parcels have the same order reference.'],
  ],
  contract: [
    ['Juniper service agreement', 'What start date does the Juniper service agreement state?', 'The Juniper service term begins on 2027-01-01', 'The Juniper service term starts on 2027-01-01', 'The service site is the north building. Billing statements go to the receiving office.'],
    ['Beryl maintenance contract', 'What end date is stated in the Beryl maintenance contract?', 'The Beryl maintenance term concludes on 2027-06-30', 'The Beryl maintenance term ends on 2027-06-30', 'The service scope covers the east elevator. Reports go in the operations folder.'],
    ['Violet storage agreement', 'What notice period does the Violet storage agreement specify?', 'Violet Works is required to give 45 days of written notice', 'Violet Works must give 45 days of written notice', 'The storage site is Unit C. Monthly invoices go to the site administrator.'],
    ['Heron support contract', 'Who will provide the Heron support handbook under the contract?', 'Heron Systems will supply the field support handbook', 'Heron Systems will provide the field support handbook', 'The support scope covers field devices. Service tickets go through the portal.'],
    ['Sable lighting agreement', 'Who is responsible for the Sable corridor lighting?', 'Sable Works has responsibility for corridor lighting', 'Sable Works is responsible for corridor lighting', 'The site includes the north garage. Inspection logs go to the property office.'],
    ['Willow rehearsal agreement', 'What start date does the Willow rehearsal agreement state?', 'The Willow rehearsal term starts on 2027-02-03', 'The Willow rehearsal term begins on 2027-02-03', 'The booking is for Room D. The venue provides a set of folding chairs.'],
    ['Starling equipment agreement', 'Who will send the Starling equipment return label?', 'Starling Equipment will dispatch the prepaid return label', 'Starling Equipment will send the prepaid return label', 'The return address is in the equipment packet. The renter retains the tracking receipt.'],
    ['Fallow facilities contract', 'What notice period does the Fallow facilities contract specify?', 'Fallow Facilities must give ninety days of written notice', 'Fallow Facilities is required to give ninety days of written notice', 'Notice delivery is by registered post. The service site is the transfer station.'],
    ['Alcove service agreement', 'What end date does the Alcove service agreement state?', 'The Alcove service term ends on March 31, 2027', 'The Alcove service term concludes on March 31, 2027', 'The scope covers quarterly inspections. Inspection reports are stored in the service archive.'],
    ['Sumac supply contract', 'Who will supply the Sumac waste containers under the contract?', 'Sumac Materials will provide the waste containers', 'Sumac Materials will supply the waste containers', 'The delivery area is marked on the site map. The receiving desk stores the packing slips.'],
    ['Onyx library agreement', 'Who is responsible for Onyx library cataloguing?', 'Maëlle North is responsible for Onyx library cataloguing', 'Maëlle North has responsibility for Onyx library cataloguing', 'The onsite inventory is arranged by shelf. The delivery receipt stays with the site office.'],
    ['Finch cleaning agreement', 'What start date is written in the Finch cleaning agreement?', 'The Finch cleaning term begins on December 15, 2026', 'The Finch cleaning term starts on December 15, 2026', 'The work covers the common areas. The service log stays at the front desk.'],
  ],
};

const lead = body => body.answer.split('\n\nCoverage:')[0];
const citation = (clause, n = 1) => `${clause} [${n}].`;
const approval = { supported: true, complete: true, evidence: [1], accepted_sentences: [1] };

async function replay(t, { kind, title, question, source, context, draft, verdict = approval, moreDocs = [], refreshFailed = false }) {
  t.mock.method(Date, 'now', () => Date.parse(NOW));
  const prompts = [];
  const f = await createProductFixture({ productRoot: root, env: { BRAIN_TIMEZONE: 'UTC', AI: {
    async run(model, input) {
      if (String(model).includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
      const messages = input.messages.map(m => m.content).join('\n');
      if (messages.includes('verify a proposed answer')) {
        prompts.push(messages);
        return { response: verdict };
      }
      return { response: draft };
    },
  } } });
  try {
    const mail = kind === 'gmail';
    const sourceKind = mail ? 'gmail' : 'drive';
    const id = '192fa7650012aabc';
    const content = mail
      ? `From: Fern Office <desk@fern.invalid>\nTo: Operations <ops@fir.invalid>\nSubject: ${title}\n\nHello,\n\n${source}. ${context}\n\nThanks,\nFern Office`
      : `${title}\n\n${context}\n\n${source}.`;
    const lastGood = refreshFailed ? '2026-12-04T14:00:00.000Z' : NOW;
    f.raw(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds)
      VALUES (?,?,'ready',?,?,?,86400)`, sourceKind, sourceKind, lastGood, lastGood, lastGood);
    const original = { source_type: sourceKind, source_id: id, title, content, occurred_at: NOW,
      uri: mail ? `https://mail.google.com/mail/u/0/#all/${id}` : `https://drive.google.com/file/d/${id}/view`,
      date_source: mail ? 'gmail_internal' : 'drive_modified', date_reliable: true,
      text_source: 'native', text_reliable: true,
      metadata: { evidence_lineage: { version: 1, kind: 'source_record' },
        ...(mail ? { category: 'gmail', extracted_as: 'gmail', thread_id: '192fa7650012aa01', labels: ['INBOX'] } : {}) } };
    const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [original, ...moreDocs.map(doc => ({ ...original, ...doc }))] },
      { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(saved.status, 200);
    assert.ok((await saved.json()).results.every(row => row.status === 'created'));
    if (refreshFailed) {
      const receipt = await f.post('/api/admin/brain/source-receipt', {
        source: sourceKind, kind: sourceKind, status: 'error', issue_code: 'AUTH_EXPIRED', run_id: 'fixture-refresh',
        lane: 'incremental', started_at: '2026-12-04T17:00:00.000Z', completed_at: '2026-12-04T17:01:00.000Z',
        walk_complete: false, docs_failed: 0, docs_refused: 0,
      }, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.equal(receipt.status, 200);
    }
    f.raw('DELETE FROM vector_outbox');
    const vectorCount = f.first('SELECT COUNT(*) AS n FROM chunks').n;
    f.raw("UPDATE install_state SET vector_projection_status='verified', vector_projection_bootstrap_base_count=? WHERE id=1", vectorCount);
    f.env.VECTORIZE.describe = async () => ({ vectorCount });
    f.env.VECTORIZE.query = async () => ({ matches: f.rows('SELECT chunk_uid AS id FROM chunks ORDER BY document_date DESC') });
    // `brain verify` judges this contract through the setup key. Only that
    // reply carries the internal confidence score.
    const asked = { q: question, limit: 8 };
    const response = await f.post('/api/rag/think', asked, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.answer_contract?.kind, 'document');
    const diagnostic = answerResponseContractDiagnostic(body);
    // The baseline's attributed-answer check looks for source kinds in its
    // projection coverage metadata. This fixture has a connector gap only.
    assert.equal(diagnostic, baseline && refreshFailed ? 'the Worker returned an incompatible source coverage note' : null);
    assert.doesNotMatch(lead(body), /\b(?:I cannot|I can't|unable to answer|documents do not answer)\b/i);
    const verified = [...prompts];
    if (!baseline) {
      const signedIn = await f.post('/api/rag/think', asked, await f.ownerHeaders());
      assert.equal(signedIn.status, 200);
      const owner = await signedIn.json();
      assert.equal(owner.answer, body.answer, 'a signed-in owner reads the same answer');
      assert.deepEqual(owner.citations, body.citations);
      assert.equal(Object.hasOwn(owner, 'confidence') || Object.hasOwn(owner, 'confidence_text'), false, 'the internal score stays behind the setup key');
    }
    return { body, prompts: verified };
  } finally { f.close(); }
}

test('36 known answers through ingestion, retrieval, verification and rendering', async t => {
  const counts = {};
  for (const [kind, cases] of Object.entries(corpus)) {
    counts[kind] = { total: cases.length, written: 0, wrong: 0 };
    for (const [title, question, source, expected, context] of cases) await t.test(title, async t => {
      const { body, prompts } = await replay(t, { kind, title, question, source, context, draft: citation(expected) });
      const written = body.answer_contract.written === true;
      if (written) counts[kind].written++;
      const correct = written ? lead(body) === citation(expected) : body.answer.includes(source);
      if (!correct) counts[kind].wrong++;
      assert.equal(correct, true);
      assert.equal(prompts.length, 1);
      if (!baseline) {
        assert.equal(written, true, `rung ${body.answer_contract.rung}, check ${body.evidence_gate?.method || 'whole draft'}`);
        assert.equal(body.answer_contract.passage_checked, true);
        assert.ok(body.confidence.percent < 90);
        assert.match(prompts[0], /SENTENCES FOR PASSAGE REVIEW:\n1\./);
      }
    });
  }
  t.diagnostic(JSON.stringify(counts));
});

test('a verified Gmail sentence survives a failed refresh with one calm coverage note', async t => {
  const [title, , source, expected, context] = corpus.gmail[0];
  const draft = citation(expected);
  const { body } = await replay(t, { kind: 'gmail', title, source, context, draft, refreshFailed: true,
    question: 'Who will send the Cinder workshop agenda according to the recent Gmail message?' });
  if (baseline) {
    assert.ok(body.answer.includes(source));
    return;
  }
  assert.ok(lead(body).startsWith(draft));
  assert.equal(body.answer_contract.written, true);
  assert.equal(body.answer_contract.passage_checked, true);
  assert.equal(body.fallback_reason, 'document_source_coverage');
  assert.match(body.source_coverage_note, /your email coverage is being confirmed/);
  assert.equal(body.answer.match(/coverage is being confirmed/g)?.length, 1);
  assert.doesNotMatch(body.answer, /AUTH_EXPIRED|reconnect|connector error/i);
});

const invoice = { kind: 'invoice', title: 'Lark INV-4920',
  source: 'Invoice total: USD 704.51', context: 'Due date: December 22, 2026. Tax: USD 31.16. The purchase order was issued December 2, 2026.',
  question: 'What invoice total and due date are shown on Lark INV-4920?' };
const total = citation('The invoice total is USD 704.51');
const due = citation('The due date is December 22, 2026');

test('two supported invoice facts survive a third fact with an unknown citation', async t => {
  const extra = 'A deposit of USD 332.79 was received [99].';
  const { body } = await replay(t, { ...invoice, draft: `${total} ${extra} ${due}`,
    verdict: { ...approval, accepted_sentences: [1, 3] } });
  assert.doesNotMatch(body.answer, /332\.79/);
  if (!baseline) {
    assert.equal(lead(body), `${total}\n${due}`);
    assert.equal(body.answer_contract.written, true);
    assert.equal(body.evidence_gate.complete, true);
    assert.deepEqual(body.citations.map(c => c.n), [1]);
  }
});

test('a supported amount survives both a different date from the same invoice and a verifier-rejected sentence', async t => {
  const wrongDate = citation('The due date is December 2, 2026');
  const irrelevant = citation('The purchase order was issued December 2, 2026');
  const { body, prompts } = await replay(t, { ...invoice, draft: `${total} ${wrongDate} ${irrelevant}`,
    verdict: { ...approval, complete: false, accepted_sentences: [1, 2] } });
  assert.doesNotMatch(lead(body), /The due date is December 2, 2026/);
  if (!baseline) {
    assert.equal(lead(body), `${total}\n\nThe records cover this part of your question, and the remaining details are still open.`);
    assert.equal(body.answer_contract.written, true);
    assert.equal(body.evidence_gate.partial, true);
    const review = prompts[0].split('SENTENCES FOR PASSAGE REVIEW:\n')[1].split('\n\nCITED DOCUMENTS:')[0];
    assert.ok(review.includes(`3. ${irrelevant}`), 'the verifier rejects a locally supported but irrelevant sentence');
    assert.ok(!review.includes(wrongDate), 'matching a literal elsewhere does not support the sentence');
    for (const gate of [{ ...body.evidence_gate, partial: false }, { ...body.evidence_gate, evidence: [] }]) {
      assert.notEqual(answerResponseContractDiagnostic({ ...body, evidence_gate: gate }), null);
    }
  }
});

test('an empty passage receipt leaves the cited source readable', async t => {
  const { body } = await replay(t, { ...invoice, draft: total,
    verdict: { supported: false, complete: false, evidence: [], accepted_sentences: [] } });
  assert.equal(body.answer_contract.written, undefined);
  assert.match(body.answer, /Invoice total: USD 704\.51/);
});

test('a newer document with a different total stays visible beside the older invoice', async t => {
  const original = { ...invoice, question: 'What invoice total is shown on Lark INV-4920?' };
  const { body } = await replay(t, { ...original, draft: total, moreDocs: [{
    source_id: '192fa7650012abce', title: 'Lark INV-4920 revised invoice', occurred_at: '2026-12-04T20:30:00.000Z',
    content: 'Lark INV-4920. The invoice total is USD 923.01. The print run included color proofs.',
  }] });
  assert.equal(body.answer_contract.written, undefined);
  assert.match(body.answer, /USD 704\.51/);
  assert.match(body.answer, /USD 923\.01/);
});

const unsupported = [
  ['different digits', 'Invoice total: USD 704.51', 'The invoice total is USD 704.15', invoice.context],
  ['different currency', 'Invoice total: USD 704.51', 'The invoice total is CAD 704.51', invoice.context],
  ['different amount field', 'Invoice total: USD 704.51', 'The invoice total is USD 31.16', invoice.context],
  ['changed amount sign', 'Balance due: -$54.17', 'The balance due is $54.17', invoice.context],
  ['split interior citation', 'Invoice total: USD 704.51', 'The invoice total is USD 704[1].51', invoice.context],
  ['different name case', 'Maëlle North will supply the Lark order checklist', 'Maëlle north will provide the Lark order checklist', 'The order sheet is in the purchasing archive.'],
  ['changed accents', 'Maëlle North will supply the Lark order checklist', 'Maelle North will provide the Lark order checklist', 'The order sheet is in the purchasing archive.'],
  ['party roles exchanged', 'Sol Finch will send the Lark invoice worksheet to Briar Lane', 'Briar Lane will dispatch the Lark invoice worksheet to Sol Finch', 'A copy of the invoice is in the order folder.'],
  ['distinct required and optional terms', 'Reed Supply may give 45 days of written notice', 'Reed Supply is required to give 45 days of written notice', 'The delivery address appears on the order form.'],
  ['different unit case', 'The sample volume is set at 250 mL', 'The sample volume is fixed at 250 ML', 'The sample container is made of glass.'],
  ['separate scale heading', 'Invoice total: USD 704.51', 'The invoice total is USD 704.51', 'All amounts in thousands. The purchase order is filed in the portal.'],
  ['contingent clause', 'Invoice total: USD 704.51', 'The invoice total is USD 704.51', 'The listed total applies only if the rush delivery is approved.'],
  ['replaced figure', 'Invoice total: USD 704.51', 'The invoice total is USD 704.51', 'Accounts corrected the listed total to USD 1,005.96.'],
  ['source-relative date', 'The pickup starts on Friday', 'The pickup begins on Friday', 'The equipment will be ready tomorrow.'],
  ['same record contains exclusive conflict', 'The sole custodian is listed as Rowan Storage', 'The sole custodian is shown as Rowan Storage', 'The sole custodian is Cinder Storage. Both names appear on separate signature pages.'],
];

test('wrong or unresolved claims stay out of written answers even with an approving verifier', async t => {
  let wrong = 0;
  for (const [label, source, rejected, context] of unsupported) await t.test(label, async t => {
    const { body } = await replay(t, { ...invoice, source, context, draft: citation(rejected) });
    if (body.answer_contract.written) wrong++;
    assert.equal(body.answer_contract.written, undefined);
    assert.ok(body.answer.includes(source));
    assert.ok(!lead(body).includes(citation(rejected)));
  });
  t.diagnostic(`${unsupported.length} adversarial controls, ${wrong} wrong written answers`);
});
