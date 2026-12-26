import { ownerMoneyDay } from './money-format.js';
import { retrievalTimeWindow } from './query-intent.js';
import { answerSentences } from './answer-sentences.js';
import { computeAnswerConfidence, ownerConfidence, ownerConfidenceLine } from './confidence.js';
import { quickBooksLabel } from './quickbooks-label.js';
import { documentFigureProvenance } from './document-answer-provenance.js';
import { questionMailDay, recordObservation } from './query-intent.js';
import { DOCUMENT_SET_ASIDE_EMPTY } from './think-candidate-policy.js';
import { DRIVE_CHECKPOINT_PENDING } from './source-receipt.js';
import { stateSentence } from './source-state.js';
import { lateSourceLabels } from './owner-source-status.js';
import { fileOwnerNote } from './file-owner.js';

const text = value => String(value || '').replace(/\s+/g, ' ').trim();
// Conservative presentation admission, not a currency conversion table.
// Unrecognized units remain quoted in coverage, never guessed as money.
const LEAD_CURRENCY = '(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|NZD|CNY|INR)';
const currencyCell = new RegExp(`^(?:${LEAD_CURRENCY}\\s+|[$€£]\\s*)[+−-]?\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?$`);
const dateLabel = doc => {
  const observed=recordObservation(doc);
  const calendar=/^calendar:(?:event_start|all_day_start)$/.test(doc.date_source || '');
  return (observed.ts ? `${doc.local_day || questionMailDay(doc, doc.question_time_zone) || String(observed.ts).slice(0, 10)}${observed.date_reliable ? '' : ' (date unverified)'}` : 'date unverified') + (doc.question_time ? `; ${calendar ? 'event ' : ''}${doc.question_time}` : '');
};
const citationNumbers = value => [...String(value).matchAll(/\[(\d+)\]/g)].map(m => Number(m[1]));
const SIGNATURE_QUESTION = /\b(?:signed|signatories|signature|executed|execution)\b/i;
export const INSTALL_SMOKE_QUESTION = 'What does the first-install smoke proof establish?';
const refusal = /\b(?:I (?:cannot|can't|must decline|am unable)|(?:documents|sources) (?:do not|don't|cannot|can't) (?:answer|provide|contain)|not (?:covered by|in) the documents|no (?:direct|supporting) evidence)\b/i;
// Acceptance screens explanation text with the same refusal detector as the
// finalizer, so its smoke-test exception cannot drift to an older sentence.
export const documentAnswerHasRefusal = value => refusal.test(String(value || ''));
const small = Object.fromEntries('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ').map((v,i)=>[v,i]));
const tens = {twenty:20,thirty:30,forty:40,fifty:50,sixty:60,seventy:70,eighty:80,ninety:90};
function figures(value) {
  const raw = String(value).replace(/\[\d+\]/g,'');
  const numeric = [...raw.matchAll(/(?:[$€£]\s*)?\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?%?/gu)].map(m=>m[0].replace(/[\s,]/g,''));
  const words = new RegExp(`\\b(?:${[...Object.keys(small),...Object.keys(tens),'hundred','thousand','million','billion','dozen','half','double','twice','triple','quarter','third'].join('|')})(?:[ -]+(?:${[...Object.keys(small),...Object.keys(tens),'hundred','thousand','million','billion','dozen','half','double','twice','triple','quarter','third','and'].join('|')}))*\\b`,'gi');
  for (const match of raw.matchAll(words)) {
    let total=0,part=0;
    for(const word of match[0].toLowerCase().split(/[ -]+/)) {
      if(word==='hundred')part=(part || 1)*100;
      else if(word==='thousand' || word==='million'){total+=(part || 1)*(word==='thousand'?1000:1000000);part=0;}
      else part+=small[word] ?? tens[word] ?? 0;
    }
    numeric.push(String(total+part));
  }
  return numeric;
}
const stop = new Set('what which when where who how does did is are was were the a an to of in on for from my our me we do it this that say says said about with have has much'.split(' '));
const terms = value => [...new Set(text(value).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])].filter(t => t.length > 2 && !stop.has(t));
const sourceText = doc => text([doc.snippet || doc.text, ...(doc.retrieval_excerpts || [])].filter(Boolean).join('\n\n'));
// These contexts need interpretation, even if a checker approves a substring.
// Quote the record with its qualifiers instead of asserting the embedded claim.
const unresolvedContext = value => /\b(?:not|no|never|cannot|can['’]t|isn['’]t|wasn['’]t|doesn['’]t|don['’]t|false|untrue|incorrect|wrong|inaccurate|invalid|reject(?:ed|ion)?|refuted|disproved|denied|disputed|unless|if|conditional|hypothetical|superseded|withdrawn|obsolete|erroneous)\b/i.test(value);
function hasClaimContext(doc) {
  // Known OCR transport warnings describe extraction, not the proposition.
  // They already force the partial-reading cap. All record prose, including
  // distant rejected-claim headings, must retain its qualification.
  const body = sourceText(doc).replace('[OCR] The text below was read from a scanned image by a machine, not from a text layer in the file. It can be wrong, and figures especially can be wrong.','')
    .replace(/\[\[page \d+: could not be read[^\]]*\]\]/g,'');
  return unresolvedContext(body);
}

// ---- High-figure grounding: full consumption, not a word list ----
// A figure reaches High only when every cited record is consumed by the
// claim: each of its sentences and lines is an exact, case-sensitive claim
// clause (250 mW is not 250 MW, mL is not ML) or a heading made of the
// record's own title words, and the title itself is plain. Every other
// sentence, in any language and in any position, is unchecked context: the
// record is quoted with it and the answer stays below High. No list of doubt
// words decides this; the lexicon below only labels reasons and long quotes.
// Uncited records that are not provably older, or that name the claim's
// field or a cited record, are shown beside the answer and also cap it.
const OCR_WARNING = '[OCR] The text below was read from a scanned image by a machine, not from a text layer in the file. It can be wrong, and figures especially can be wrong.';
const withoutTransport = value => String(value || '').split(OCR_WARNING).join(' ').replace(/\[\[page \d+: could not be read[^\]]*\]\]/g, ' ');
const withoutCitations = value => String(value || '').replace(/\s*\[\d+\]/g, '');
const NUMBER_WORDS = new Set([...Object.keys(small), ...Object.keys(tens), 'hundred', 'thousand', 'million', 'billion']);
const SUBJECT_STOP = new Set([...stop, ...'and but nor not its his her their they them then than also any all can may will shall should would could been being per via into onto upon under over after before each every other such same there here which whose whom whether while within without between among also only very more most less least some than that these those this into out off was were has had have the for are its our your yours'.split(' ')]);
const DOUBT = /\b(?:not|no|never|none|nor|neither|cannot|can['’]t|isn['’]t|wasn['’]t|aren['’]t|weren['’]t|doesn['’]t|don['’]t|didn['’]t|won['’]t|false|untrue|incorrect|wrong|inaccurate|invalid|void|reject\w*|refut\w*|disprov\w*|den(?:y|ied|ies)|disput\w*|contest\w*|retract\w*|withdr[ae]w\w*|supersed\w*|replac\w*|correct(?:ed|ion|ions|s)|revis\w*|amend\w*|updat\w*|chang\w*|obsolete|outdated|erroneous|errors?|mistak\w*|fiction\w*|fictitious|fake|fabricat\w*|invent\w*|made up|satir\w*|parod\w*|jok(?:e|es|ing)|hypothetical|conditional|unless|if|whether|assum\w*|estimat\w*|approximat\w*|draft|proposed|pending|tentative|unconfirmed|unverified|alleg\w*|suppos\w*|purport\w*|doubt\w*|question\w*|uncertain|unclear|ignor\w*|disregard\w*|discard\w*|cancel\w*|rescind\w*|revok\w*|annul\w*|expir\w*|former|previous\w*|prior|earlier|longer|instead|rather|but|however|although|though|except|until)\b/iu;
const CLAIM_NOUN = '(?:claims?|figures?|numbers?|values?|amounts?|statements?|assertions?|entr(?:y|ies)|readings?|estimates?|data|information|lines?|sentences?|clauses?|items?|results?|facts?|quotes?|quotations?|totals?|specifications?|specs?|documents?|records?|pages?|sections?|paragraphs?|texts?|contents?|notes?|memos?|reports?|versions?|cop(?:y|ies))';
const CLAIM_REFERENCE = new RegExp(String.raw`\b(?:above|below|foregoing|preceding|following|aforementioned|aforesaid|herein|hereof|hereto|thereof|therein|thereto|hereby|everything|anything|nothing|everyone|nobody|ditto|ibid)\b|\b(?:the|this|that|these|those|such|said|each|every|any|all|no|both|either|neither|other|another)\s+(?:[\p{L}\p{N}-]+\s+){0,2}?${CLAIM_NOUN}\b`, 'iu');
const words = value => text(withoutCitations(value)).match(/[\p{L}\p{N}]+(?:['’.\/-][\p{L}\p{N}]+)*/gu) || [];
// The exact claim: whitespace collapsed, a trailing full stop dropped, case
// and every other character kept.
const exactClause = value => text(value).replace(/[.\s]+$/, '');
// Citations are accepted only at the end of a sentence ("units [1][2]." or
// "units. [1]"). A marker anywhere else could split a figure: 250[1]0.
function claimBody(sentence) {
  const s = text(sentence);
  const body = s.replace(/([.!?])\s*(?:\[\d+\]\s*)+$/, '$1').replace(/(?:\s*\[\d+\])+\s*([.!?]*)\s*$/, '$1');
  return { body, interiorCitation: /\[\d+\]/.test(body) };
}

// Compare whole statements using a small set of equivalent predicates. Keep
// the subject, object, qualifiers and literals in order and case-sensitive.
// Word overlap or co-occurrence of an amount and a name cannot bind a fact.
const PASSAGE_PREDICATES = [
  [/^(.+?) (?:totals|comes to|total|come to) ((?:[$€£]|[A-Z]{3} )\d.*)$/u, '$1 totals $2'],
  [/^(.+?) (?:is due on|has a due date of) (.+)$/u, '$1 is due on $2'],
  [/^(.+?) (?:starts|begins) on (.+)$/u, '$1 starts on $2'],
  [/^(.+?) (?:ends|concludes) on (.+)$/u, '$1 ends on $2'],
  [/^(.+?) will (?:send|dispatch) (.+)$/u, '$1 will send $2'],
  [/^(.+?) will (?:provide|supply) (.+)$/u, '$1 will provide $2'],
  [/^(.+?) (?:is responsible for|has responsibility for) (.+)$/u, '$1 is responsible for $2'],
  [/^(.+?) (?:is|has been) scheduled for (.+)$/u, '$1 is scheduled for $2'],
  [/^(.+?) (?:must|is required to) (give|submit|deliver|return|notify|pay) (.+)$/u, '$1 must $2 $3'],
  [/^(.+?) (?:is set at|is fixed at) (.+)$/u, '$1 is set at $2'],
  [/^(.+?) (?:is listed as|is shown as) (.+)$/u, '$1 is listed as $2'],
];
const PASSAGE_CONTEXT = /\b(?:scale|thousands|millions|billions|illustrative|example|sample|template|training|mock|test data|drafts|replacement (?:invoice|agreement|contract|schedule)|disagree\w*|retest\w*|overstat\w*|understat\w*|bogus|prank|typo|brochure)\b|[$€£]\s*['’]?0{3}\b|\b0{3}s\b/iu;
function passageKey(value) {
  const clause = exactClause(value);
  for (const [pattern, replacement] of PASSAGE_PREDICATES) {
    if (pattern.test(clause)) return clause.replace(pattern, replacement);
  }
  const invoiceField = /^(Invoice total|Invoice amount|Total due|Balance due|Due date): (.+)$/u.exec(clause);
  return invoiceField ? `The ${invoiceField[1].toLowerCase()} is ${invoiceField[2]}` : clause;
}

/** Find locally bound sentences for the verifier. Only complete readable
 * records are eligible. The verifier still checks question scope, context and
 * each sentence's meaning. This reads the supplied evidence without I/O.
 */
export function documentPassageCandidates(draft, docs) {
  const sentences = answerSentences(draft);
  if (sentences.length > 12) return [];
  const keys = new Map();
  for (const doc of docs) {
    const body = sourceText(doc);
    if (!doc.read_complete || !doc.text_reliable || doc.scanned || /^ocr/.test(doc.text_source || '') ||
        doc.source_kind === 'quickbooks' || doc.authority?.operative_section || doc.selection?.state === 'unresolved' ||
        !body || body.length > DOCUMENT_PROMPT_CHARS || doc.retrieval_excerpts?.length) continue;
    const context = [doc.title, doc.top_folder, doc.uri, body].filter(Boolean).join('\n');
    const uncertainty = withoutTransport(context).replace(/[\w.+-]+@[\w.-]+\.[a-z]+|\b(?:inventory|inventories|replacement)\b/gi, '');
    if (PASSAGE_CONTEXT.test(context) || DOUBT.test(uncertainty)) continue;
    const { rows, bySentence } = recordFeatures(doc);
    const rawLines = (doc.quotation_lines || []).filter(line => body.includes(line)).flatMap(answerSentences);
    keys.set(doc.n, new Set([...rows.map(row => row.text), ...bySentence.map(row => row.text), ...rawLines].map(passageKey)));
  }
  return sentences.flatMap((sentence, index) => {
    const { body, interiorCitation } = claimBody(sentence);
    const citations = [...new Set(citationNumbers(sentence))];
    if (body.length < 8 || interiorCitation || !citations.length || /[?!;]|^\W/u.test(body) ||
        /^(?:I|we|you|it|they|he|she|this|that|these|those|also)\b/i.test(body) ||
        /\b(?:above|below|preceding|aforementioned|herein|thereof|ibid)\b/i.test(body) || documentAnswerHasRefusal(body)) return [];
    const key = passageKey(body);
    return citations.every(n => keys.get(n)?.has(key)) ? [{ number: index + 1, sentence, citations }] : [];
  });
}
// Light stemming so pumps, pump's and per-pump all name the field "pump".
function stem(word) {
  const w = word.toLowerCase().replace(/['’]s$/, '').replace(/['’]$/, '');
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && /(?:ss|x|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !/(?:ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}
const tokens = value => text(withoutCitations(value)).match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu) || [];
const contentStem = word => !/\d/.test(word) && word.length > 2 && !SUBJECT_STOP.has(word.toLowerCase()) && !NUMBER_WORDS.has(word.toLowerCase()) && !/^(?:usd|eur|gbp|cad|aud)$/i.test(word);
const allTerms = value => new Set(tokens(value).filter(contentStem).map(stem));
// The claim's field: content words, without the units and currency beside
// its figures.
function fieldTerms(value) {
  const list = tokens(value);
  const units = new Set();
  list.forEach((word, i) => { if (/\d/.test(word) || NUMBER_WORDS.has(word.toLowerCase())) { units.add(i-1); units.add(i+1); } });
  return [...new Set(list.filter((word, i) => !units.has(i) && contentStem(word)).map(stem))];
}
// The clause with every figure and its unit masked, case-folded: equal
// skeletons with different exact clauses mean the draft changed a figure,
// a unit or a case. Used only to name the reason.
function skeleton(value) {
  const list = words(value).map(word => word.toLowerCase());
  return list.map((word, i) => /\d/.test(word) || NUMBER_WORDS.has(word) || /\d/.test(list[i-1] ?? '') || NUMBER_WORDS.has(list[i-1] ?? '') ? '#' : word).join(' ');
}
// A title is plain when each of its words is a figure or date, a word the
// claim states, a question subject also present in the body, or a neutral
// record-kind word. Question wording alone cannot validate title authority.
// Anything else (WITHDRAWN, Superseded, Draft, Example, Brochure, an unknown
// word) is unchecked and keeps the title beside the quote.
const PLAIN_TITLE_WORDS = new Set(('agreement contract invoice bill receipt statement specification spec datasheet sheet memo memorandum letter ' +
  'email mail message note minute meeting call transcript report record lease policy schedule order purchase quote quotation form ' +
  'certificate summary file document doc page attachment term condition handbook manual guide notice confirmation ticket booking ' +
  'reservation itinerary calendar event review service equipment product vendor supplier customer client account company project ' +
  'sale office store owner team signed executed final official inc llc ltd corp pdf docx txt csv xlsx ' +
  're fw fwd and of for the a an to with from by on in at').split(/\s+/).map(stem));
function uncheckedTitleWords(doc, allowed) {
  return [...new Set(tokens(doc.title || '').filter(word => !/^\d+$/.test(word) && !allowed.has(stem(word)) && !PLAIN_TITLE_WORDS.has(stem(word))))];
}
const lines = value => String(value || '').split(/\r?\n+/).flatMap(line => answerSentences(line)).map(s => text(s)).filter(Boolean);
// Each record sentence is analysed once per request.
const featureCache = new WeakMap();
function recordFeatures(doc) {
  const key = `${doc.title}\u0000${sourceText(doc)}`;
  const cached = featureCache.get(doc);
  if (cached?.key === key) return cached.value;
  const titleWords = new Set(tokens(doc.title || '').map(word => word.toLowerCase()));
  const body = withoutTransport([doc.snippet || doc.text, ...(doc.retrieval_excerpts || [])].filter(Boolean).join('\n\n')).split(`[${doc.title}]`).join('\n');
  // Lines and sentences both count: a scale header on its own line is a row
  // the claim must consume, and a sentence wrapped across lines still binds.
  const byLine = lines(body);
  const bySentence = answerSentences(body).map(s => text(s)).filter(Boolean);
  const row = sentence => ({ text:sentence, exact:exactClause(withoutCitations(sentence)), skeleton:skeleton(sentence),
    doubt:DOUBT.test(sentence), terms:allTerms(sentence), names:new Set(tokens(sentence).map(stem)), values:figures(sentence),
    heading: tokens(sentence).length > 0 && tokens(sentence).every(word => titleWords.has(word.toLowerCase())) });
  const value = { rows:byLine.map(row), exact:new Set([...byLine, ...bySentence].map(s => exactClause(withoutCitations(s)))), bySentence:bySentence.map(row) };
  featureCache.set(doc, { key, value });
  return value;
}
const quoteOf = value => text(value).slice(0, 240);
// Source text and titles can contain "[0]" or "[13]". Written as the JSON
// escape \u005b the bracket still decodes (JSON.parse) to the exact source
// text, but it can no longer read as a citation marker: every [n] left in
// the reading is one.
export const markerSafe = value => String(value).replace(/\[(?=\d+\])/g, '\\u005b');
const QUOTED_CONTEXT = 3;
// An uncited record names the claim when one of its sentences is not the
// claim itself and shares at least two of the claim's field words (the one
// word of a one-word field) and at least half of them ("Storage fees were
// raised" names "The monthly storage fee"; "The late fee is $50" does not),
// or carries every word of a cited record's title.
function namesField(row, field) {
  if (!field.length) return false;
  const shared = field.filter(term => row.terms.has(term)).length;
  return shared >= Math.min(2, field.length) && shared * 2 >= field.length;
}
function namesClaim(doc, anchor, citedTitles) {
  return recordFeatures(doc).rows.find(row => row.exact !== anchor.exact && (namesField(row, anchor.field) ||
    citedTitles.some(title => title.length > 1 && title.every(term => row.names.has(term)))));
}
function claimGrounding(sentence, docs, { question = '', claims = new Set(), claimText = '', verifiedClauses = new Set() } = {}) {
  const { body, interiorCitation } = claimBody(sentence);
  const anchor = { exact:exactClause(body), skeleton:skeleton(body), field:fieldTerms(body), doubt:DOUBT.test(body) };
  const cited = docs.filter(d => citationNumbers(sentence).includes(d.n) && sourceText(d));
  const doubts = [];
  const disputed = [];
  const doubt = (kind, reason) => { if (!doubts.some(d => d.reason === reason)) doubts.push({ kind, reason }); };
  // Reasons are explanation text: they name the draft claim and each record
  // by citation number, never by quoting the draft, a source sentence or a
  // title. Those are in the attributed quotes, where a figure is evidence;
  // in a reason it would read as an unquoted money figure.
  const claim = cited.length ? `The draft claim citing ${documentRecordReferences(cited.map(d => d.n))}` : 'A draft claim';
  let exact = !interiorCitation && cited.length > 0 && anchor.exact.length >= 8;
  if (interiorCitation) doubt('paraphrase', `${claim} carries a citation marker inside it; only sentence-end citations are accepted.`);
  if (anchor.exact.length < 8) doubt('paraphrase', `${claim} is too short to bind to a source clause.`);
  if (!cited.length) doubt('paraphrase', `${claim} cites no readable record.`);
  if (anchor.doubt && !verifiedClauses.has(anchor.exact)) doubt('qualified', `${claim} is itself qualified, so it is reported as what the record says.`);
  const claimWords = tokens(claimText).map(stem);
  const questionWords = tokens(question).map(stem);
  for (const d of cited) {
    const record = recordFeatures(d);
    const named = documentRecordReference(d.n);
    if (!record.exact.has(anchor.exact)) {
      exact = false;
      const changed = [...record.rows, ...record.bySentence].find(row => row.skeleton === anchor.skeleton);
      if (changed) doubt('figure', `The draft changes a figure, unit or letter case that ${named} states; the source wording is used.`);
      else doubt('paraphrase', `${sentenceStart(named)} has no sentence identical to the claim, with the same figures, units and letter case.`);
      continue;
    }
    // A question can name a rejected/example record while asking for an
    // operative figure. Only record-body evidence can corroborate those title
    // words; full consumption and the heading cap then retain its qualifiers.
    // Transport title wrappers are already removed from record.rows.
    const bodyWords = new Set(record.rows.flatMap(row => tokens(row.text).map(stem)));
    const allowed = new Set([...claimWords, ...questionWords.filter(word => bodyWords.has(word))]);
    const unchecked = uncheckedTitleWords(d, allowed);
    if (unchecked.length) doubt('title', `The title of ${named} has ${unchecked.length === 1 ? 'a word' : 'words'} that ${unchecked.length === 1 ? 'was' : 'were'} not checked against the claim.`);
    const context = record.rows.filter(row => !claims.has(row.exact) && !row.heading);
    if (context.length) {
      doubt('context', `${sentenceStart(named)} has ${context.length === 1 ? 'another sentence that was' : `${context.length} other sentences that were`} not checked against the claim and may qualify, retract or replace it.`);
    }
  }
  // A cited record's title, figures included ("Specification 1"), names it.
  const citedTitles = cited.map(d => [...new Set(tokens(d.title || '').filter(word => !SUBJECT_STOP.has(word.toLowerCase())).map(stem))]);
  for (const d of docs.filter(d => !cited.includes(d) && sourceText(d))) {
    const row = namesClaim(d, anchor, citedTitles);
    if (!row) continue;
    disputed.push(d);
    // The finalizer quotes this record beside the answer (it is not provably
    // older, or it names the claim), so its citation number names it.
    const reason = `${sentenceStart(documentRecordReference(d.n))} (${dateLabel(d)}) has a sentence on the same subject that may dispute or supersede the claim.`;
    if (!doubts.some(x => x.reason === reason && x.doc === d)) doubts.push({ kind:'dispute', reason, doc:d });
  }
  return { exact, grounded: exact && doubts.length === 0, doubts, disputed };
}

// The verifier may bind prose to complete source sentences, as the synthesis
// reader already does. A model's approval alone is insufficient: consume every
// proposed sentence and citation, and recheck the spans against the authorized
// whole native reading. Qualified, disputed and unrecognized title context
// retain the attributed fallback. Numerical claims additionally require known
// primary lineage and lossless clause equivalence, including every subject,
// figure, unit and qualifier. This is presentation admission, never High proof;
// the provenance results and the prior reading's data ceiling remain intact.
function sourceBoundProse(sentences, claims, docs, question) {
  if (!sentences.length || sentences.length > 12 ||
      !Array.isArray(claims) || claims.length !== sentences.length) return null;
  const bindings = [];
  for (const sentence of sentences) {
    const matches = claims.filter(claim => text(claim?.text) === text(sentence));
    const evidence = matches.length === 1 ? matches[0].evidence : null;
    const cited = citationNumbers(sentence);
    if (claimBody(sentence).interiorCitation || !cited.length || new Set(cited).size !== cited.length ||
        !Array.isArray(evidence) || evidence.length !== cited.length ||
        new Set(evidence.map(span => span?.n)).size !== evidence.length ||
        !cited.every(n => evidence.some(span => span?.n === n))) return null;
    for (const span of evidence) {
      const doc = docs.find(doc => doc.n === span?.n);
      const quote = typeof span?.quote === 'string' ? text(span.quote) : '';
      if (!doc || quote.length < 8 || quote.length > 2000 || doc.read_complete !== true || doc.text_reliable !== true ||
          doc.text_source !== 'native' || doc.scanned || doc.source_kind === 'quickbooks' ||
          figures(sentence).length > 0 && (doc.lineage?.status !== 'known' || doc.lineage.kind !== 'source_record' ||
            doc.lineage.derived !== false || passageKey(claimBody(sentence).body) !== passageKey(quote)) ||
          DOUBT.test(quote) || recordFeatures(doc).rows.some(row => row.doubt && CLAIM_REFERENCE.test(row.text)) ||
          !sourceText(doc).includes(quote) || !recordFeatures(doc).exact.has(exactClause(quote))) return null;
      bindings.push({ quote, n: doc.n });
    }
  }
  const context = { question, claimText: bindings.map(b => b.quote).join(' '),
    claims: new Set(bindings.map(b => exactClause(b.quote))) };
  const grounding = bindings.map(b => claimGrounding(`${b.quote} [${b.n}]`, docs, context));
  return grounding.every(g => g.exact && g.doubts.every(d => d.kind === 'context')) ? grounding : null;
}

// Provider memo/detail fields are not approved financial claims. A rejected
// books draft still gets the canonical source observation, without promoting
// a claim-shaped party label or an unrelated memo amount into the answer.
function booksReading(doc) {
  if (doc.source_kind !== 'quickbooks') return null;
  const raw = sourceText(doc);
  const start = raw.search(/\b(?:Bank account |Credit Card account |Invoice \S+ (?:to|for) |Bill \S+ from |Bill payment to )/);
  if (start < 0) return null;
  const head = raw.slice(start).split(/\. QuickBooks\b/)[0];
  const parts = [...head.matchAll(/:\s+(?=(?:balance|total|open balance|remaining credit)\s+[A-Z]{3}\s|[A-Z]{3}\s+-?\d)/g)];
  if (!parts.length) return null;
  const at = parts.at(-1).index;
  const subject = head.slice(0, at).replace(/^(?:Bank|Credit Card) account |^Invoice \S+ (?:to|for) |^Bill \S+ from |^Bill payment to /, '').replace(/ on \d{4}-\d{2}-\d{2}$/, '');
  const unsafe = quickBooksLabel(subject) === null;
  return { extract:unsafe ? head.slice(at + 2) : head, unsafe };
}
// The one title a numbered result carries: the Worker's citation projection
// (index.js citationCandidateForResult), the reading's attribution and
// uncited-record lines, and acceptance's rebuild of them all use it. The
// stored title is kept whole (no length cut: a qualifier past any cut must
// still reach the provenance check), and a null or empty title is "untitled".
export const documentResultTitle = title => title || 'untitled';
const recordTitle = doc => booksReading(doc)?.unsafe ? 'QuickBooks record (party label unverified)' : documentResultTitle(doc.title);
export { recordTitle as documentRecordTitle, dateLabel as documentDateLabel };
// Explanation text names a record by the number it is cited with in the
// answer ("cited record 3"): no bracket, so it cannot read as an [n] marker,
// and no title, so a title's figures cannot read as a money figure.
export const documentRecordReference = n => Number.isSafeInteger(n) ? `cited record ${n}` : 'a cited record';
// Several records: "cited records 2 and 5", "cited records 1, 2 and 5".
export function documentRecordReferences(numbers) {
  const list = [...new Set(numbers)];
  if (list.length <= 1) return documentRecordReference(list[0]);
  if (!list.every(Number.isSafeInteger)) return 'several cited records';
  return `cited records ${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}
const sentenceStart = value => value.charAt(0).toUpperCase() + value.slice(1);

// Model confidence is presentation metadata only when it is a standalone
// label. A cited sentence reporting a source's percentage remains evidence.
function cleanDraft(draft, docs) {
  let ceiling = 100;
  const body = String(draft || '').split('\n').filter(line => {
    const label = /^\s*(?:#{1,6}\s*)?\*{0,2}Confidence\s*:?\*{0,2}\s*:?\s*(?:High|Medium|Low)\s*\((\d+)%\)/i.exec(line);
    if (!label) return true;
    if (citationNumbers(line).some(n => docs.some(d => d.n === n && sourceText(d).includes(text(line.replace(/\[\d+\]/g, '')))))) return true;
    ceiling = Math.min(ceiling, Number(label[1]));
    return false;
  }).join('\n').trim();
  return { body, ceiling };
}

function supportedFigures(sentence, docs) {
  const cited = docs.filter(d => citationNumbers(sentence).includes(d.n));
  return cited.length > 0 && figures(sentence).every(value => cited.some(d => figures(sourceText(d)).includes(value)));
}

// A record short enough to read in one glance is quoted whole: no selection
// rule can then drop a qualifier, a scale header or a later correction.
// Longer records are quoted by selection and named as partly quoted.
// A leading OCR transport warning is extraction metadata with its own
// reliability cap, not record text; the rest stays one contiguous span.
const FULL_QUOTE_CHARS = 1200;
// One record's quote is bounded. A longer record, or a longer selected span,
// is quoted by a window and named as partly quoted, which already keeps the
// answer below High. 0.4.28 reads whole stored records (up to 500 chunks), so
// without this bound one reading pasted every record whole. The readable
// records of one reading share READING_QUOTE_CHARS: 12 records get
// QUOTE_MAX_CHARS each, and a reading of fewer records keeps a longer span.
const QUOTE_MAX_CHARS = 4000;
const READING_QUOTE_CHARS = 12 * QUOTE_MAX_CHARS;
const quoteLimitFor = count => Math.max(QUOTE_MAX_CHARS, Math.floor(READING_QUOTE_CHARS / Math.max(1, count)));
function wholeRecord(doc) {
  let body = sourceText(doc);
  while (body.startsWith(OCR_WARNING)) body = body.slice(OCR_WARNING.length).trim();
  return body;
}
const quotedWhole = (doc, limit = QUOTE_MAX_CHARS) => {
  if (booksReading(doc)) return false;
  const length = wholeRecord(doc).length;
  return length <= limit && (length <= FULL_QUOTE_CHARS || hasClaimContext(doc));
};
// A cut never splits a figure, a date or a signed or currency amount: a quote
// of "$12,345,678.90" that starts at "45,678.90" shows the owner a different
// figure. True when the cut at `at` falls between two characters of one.
const digitAt = (body, at) => at >= 0 && at < body.length && /\p{Nd}/u.test(body[at]);
function splitsFigure(body, at) {
  if (at <= 0 || at >= body.length) return false;
  if (digitAt(body, at)) return digitAt(body, at - 1) || /[.,:\/$€£¥+\-(]/u.test(body[at - 1]);
  return digitAt(body, at - 1) && (body[at] === '%' || /[.,:\/-]/.test(body[at]) && digitAt(body, at + 1));
}
// A window edge inside a figure moves inward past it, so the bound still
// holds; edges at whitespace or a sentence end are unchanged.
function figureSafe(body, start, end) {
  let from = start, to = end;
  while (from < to && splitsFigure(body, from)) from++;
  while (to > from && splitsFigure(body, to)) to--;
  while (from < to && /\s/u.test(body[from])) from++;
  while (to > from && /\s/u.test(body[to - 1])) to--;
  return from < to ? [from, to] : [start, end];
}
// The shared splitter rereads the text before each full stop, so one record
// of hundreds of thousands of characters costs seconds. A longer record is
// read in blocks of SPLIT_BLOCK_CHARS: a block keeps the sentences that end
// inside it and the next block starts where they end, so a record whose
// sentences each fit in a block splits exactly as the shared splitter would
// (abbreviations such as "Inc." keep their clause). A longer run with no
// sentence end (a table, a CSV export, an OCR form) is cut at whitespace and
// never inside a figure. Two pieces and a QUOTE_LEAD_CHARS lead fit in the
// smallest quote bound, so a row cut between pieces is still quoted whole.
const SPLIT_BLOCK_CHARS = 1600;
const QUOTE_LEAD_CHARS = 400;
// A sentence ending this close to a block's end can still take a citation
// marker written after it, so an earlier sentence end is preferred.
const SPLIT_LOOKAHEAD = 64;
function recordSentences(body) {
  if (body.length <= SPLIT_BLOCK_CHARS) return answerSentences(body);
  const sentences = [];
  for (let at = 0; at < body.length;) {
    let end = Math.min(body.length, at + SPLIT_BLOCK_CHARS);
    if (end === body.length) { sentences.push(...answerSentences(body.slice(at))); break; }
    const block = body.slice(at, end);
    const found = answerSentences(block);
    const ends = [];
    for (let i = 0, cursor = 0; i < found.length; i++) {
      const start = block.indexOf(found[i], cursor);
      if (start < 0) break;
      cursor = start + found[i].length;
      ends.push(cursor);
    }
    // The block's last sentence may continue past it; the others are whole.
    let keep = Math.min(ends.length, found.length - 1);
    while (keep > 1 && ends[keep - 1] > block.length - SPLIT_LOOKAHEAD) keep--;
    if (keep > 0) {
      sentences.push(...found.slice(0, keep));
      at += ends[keep - 1];
      continue;
    }
    // One sentence longer than a block: cut at its last whitespace, or else
    // at the last place that does not split a figure.
    let cut = end;
    while (cut > at && !/\s/u.test(body[cut])) cut--;
    if (cut > at) end = cut;
    else {
      cut = end;
      while (cut > at + 1 && splitsFigure(body, cut)) cut--;
      if (cut > at + 1) end = cut;
    }
    sentences.push(...answerSentences(body.slice(at, end)));
    at = end;
  }
  return sentences;
}
export { recordSentences as documentRecordSentences };
// Each sentence's [start, end) in the record text, located in order. A
// sentence that cannot be located has no offset and is never a window edge.
function sentenceOffsets(body, sentences) {
  const offsets = [];
  let cursor = 0;
  sentences.forEach((sentence, index) => {
    const at = body.indexOf(sentence, cursor);
    if (at < 0) return;
    offsets[index] = [at, at + sentence.length];
    cursor = at + sentence.length;
  });
  return offsets;
}
// A bounded contiguous window of one record. The anchor is the candidate
// sentence naming the most question terms, scored without the stored chunk
// label "[title]" (a label would match the title words of every chunk); a
// figure breaks a tie, then the earlier sentence wins. Up to QUOTED_CONTEXT
// whole sentences before it are kept within half the bound, then whole
// following sentences up to the bound. When no whole sentence before it fits
// (a table row can start in the piece before the anchor), the window keeps up
// to QUOTE_LEAD_CHARS of that sentence's end, from a whitespace, and reserves
// that room first. A sentence longer than the bound is cut at whitespace.
// The result is one [start, end) range of the record text whose edges never
// split a figure.
function boundedWindow(doc, body, sentences, offsets, candidates, question, limit, fallbackStart = 0) {
  const label = `[${doc.title}]`;
  const words = terms(question);
  const anchors = candidates.filter(index => offsets[index]).map(index => {
    const sentence = sentences[index].split(label).join(' ');
    const lower = sentence.toLowerCase();
    return { index, hits: words.filter(word => lower.includes(word)).length, figure: figures(sentence).length > 0 ? 1 : 0 };
  });
  let start = fallbackStart, end = fallbackStart;
  if (anchors.length) {
    const best = anchors.reduce((a, b) => b.hits > a.hits || (b.hits === a.hits && b.figure > a.figure) ? b : a).index;
    let from = best;
    while (from > best - QUOTED_CONTEXT && offsets[from - 1] && offsets[best][1] - offsets[from - 1][0] <= limit / 2) from--;
    const lead = from === best && offsets[best - 1] ? QUOTE_LEAD_CHARS : 0;
    start = end = offsets[from][0];
    for (let i = from; i < sentences.length && offsets[i] && offsets[i][1] - start <= limit - lead; i++) end = offsets[i][1];
    if (lead && end > start) {
      let at = Math.max(offsets[best - 1][0], start - lead);
      if (at > offsets[best - 1][0]) while (at < start && !/\s/u.test(body[at])) at++;
      if (at < start) start = at;
    }
  }
  if (end === start) {
    const cut = body.lastIndexOf(' ', start + limit);
    end = cut > start ? cut : Math.min(body.length, start + limit);
  }
  return figureSafe(body, start, end);
}
function recordExtract(doc, question, limit = QUOTE_MAX_CHARS) {
  const books = booksReading(doc);
  if (books) return books.extract;
  if (quotedWhole(doc, limit)) return wholeRecord(doc);
  const words = terms(question);
  const sentences = recordSentences(sourceText(doc));
  const scored = sentences.map((sentence, index) => ({ sentence, index,
    score: words.filter(word => sentence.toLowerCase().includes(word)).length }));
  const signatureQuestion = SIGNATURE_QUESTION.test(question);
  const calendarWord = /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/i;
  const matches = scored.filter(item => item.score > 0 || figures(item.sentence).length > 0 || calendarWord.test(item.sentence) ||
    signatureQuestion && /\b(?:signed|signatories|signature|executed|execution|witness)\b/i.test(item.sentence));
  // An exact record read still has an answer when none of the query's terms
  // occur verbatim. Whole sentences preserve subjects, negations and figures.
  const selected = (matches.length ? matches : scored.slice(0,2)).map(item => item.index);
  if (!selected.length) return '';
  // A qualifier travels with the quote. Every sentence with a figure is
  // already selected, so a qualifier is any other sentence with doubt wording
  // or an explicit reference to a claim. Extraction warnings keep their cap.
  const transport = sentence => OCR_WARNING.includes(text(sentence)) || /^\[\[page \d+: could not be read/.test(text(sentence));
  const chosen = new Set(selected);
  const qualifying = sentences.map((sentence, index) => index).filter(index => !chosen.has(index) &&
    !transport(sentences[index]) && (DOUBT.test(sentences[index]) || CLAIM_REFERENCE.test(sentences[index])));
  const span = [...selected, ...qualifying];
  // A long record can select thousands of sentences: no argument spreading.
  const first = span.reduce((a, b) => Math.min(a, b)), last = Math.min(sentences.length-1, span.reduce((a, b) => Math.max(a, b))+1);
  const body = sourceText(doc);
  const offsets = sentenceOffsets(body, sentences);
  const start = offsets[first] ? offsets[first][0] : 0, end = offsets[last] ? offsets[last][1] : body.length;
  // Slice the original span rather than joining splitter output. A quote must
  // retain punctuation, filenames and the context between selected sentences.
  if (end - start <= limit) return body.slice(...figureSafe(body, start, end));
  return body.slice(...boundedWindow(doc, body, sentences, offsets, selected, question, limit, start));
}

export function documentEvidenceExcerpt(doc, question) {
  const limit = 500;
  const extract = recordExtract(doc, question, limit);
  const splitPair = extract.codePointAt(limit - 1) > 0xffff;
  const [, end] = figureSafe(extract, 0, Math.min(extract.length, limit - Number(splitPair)));
  return extract.slice(0, end);
}

// The window of a long record that the answer and verifier prompts carry,
// anchored on the sentence naming the most question terms (the record start
// when none does). The finalizer still grounds every claim against the whole
// stored record, so text outside the window still keeps an answer below High.
export const DOCUMENT_PROMPT_CHARS = 8000;
export function documentPromptWindow(doc, question, limit = DOCUMENT_PROMPT_CHARS, atEnd = false) {
  const body = text(doc.snippet || doc.text);
  if (body.length <= limit) return null;
  // What was agreed to do stands at the end of a call, whatever words the question has.
  if (atEnd) {
    const start = Math.max(body.length - limit, body.indexOf(' ', body.length - limit) + 1);
    return { text:body.slice(start), start, end:body.length, total:body.length };
  }
  const sentences = recordSentences(body);
  const words = terms(question);
  const candidates = sentences.map((sentence, index) => index).filter(index => {
    const lower = sentences[index].split(`[${doc.title}]`).join(' ').toLowerCase();
    return words.some(word => lower.includes(word));
  });
  const offsets = sentenceOffsets(body, sentences);
  let [start, end] = boundedWindow(doc, body, sentences, offsets, candidates, question, limit);
  // The asked call has its own limit. Its best match often stands at the end,
  // so the room that is left goes to what was said before it.
  if (limit > DOCUMENT_PROMPT_CHARS) {
    for (let i = offsets.findLastIndex(at => at && at[0] < start); i >= 0 && offsets[i] && end - offsets[i][0] <= limit; i--) start = offsets[i][0];
  }
  return { text:body.slice(start, end), start, end, total:body.length };
}

function documentAttribution(doc, question, limit) {
  const primary={...doc,retrieval_excerpts:[]};
  return {
    n: doc.n, source: doc.source, source_kind: doc.source_kind, ref: doc.ref,
    date: dateLabel(doc), title: recordTitle(doc), quotation: recordExtract(primary, question, limit),
    excerpts: (doc.retrieval_excerpts || []).map(text),
  };
}

// These words say what the owner asks about a record, not which record. Half an inbox says
// "and you can pay online": ranked on "and" or "pay", those mails buried the invoice itself.
const PAYMENT_ASKED = new Set('pay pays paid paying payment payments owe owes owed'.split(' '));
// Presentation only: retrieval order is not answer relevance. Keep the evidence
// population and its confidence inputs unchanged, including contrary records.
function questionOrderedRecords(records, question, cited) {
  if (question===INSTALL_SMOKE_QUESTION) return records;
  // One and many are the same word here: "how does she want the invoices" is answered by the note
  // "she wants every invoice as one PDF".
  const words = [...new Set(terms(question).filter(word => !SUBJECT_STOP.has(word) && !PAYMENT_ASKED.has(word)).map(stem))];
  const sets = records.map(doc => new Set(terms(`${doc.title || ''} ${sourceText(doc)}`).map(stem)));
  const identifiers=value=>new Set(text(value).toLowerCase().match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)+/gu)||[]);
  const asked=identifiers(question),named=records.map(doc=>identifiers(`${doc.title || ''} ${sourceText(doc)}`));
  const weight = new Map(words.map(word => [word, 1 / Math.max(1, sets.filter(set => set.has(word)).length)]));
  const ordered = records.map((doc, i) => ({doc, i, identifiers:[...asked].filter(id=>named[i].has(id)).length,
    score:words.reduce((sum, word) => sum + (sets[i].has(word) ? weight.get(word) : 0), 0)}))
    .sort((a,b) => b.identifiers-a.identifiers || b.score-a.score || Number(cited.has(b.doc.n))-Number(cited.has(a.doc.n)) || a.i-b.i);
  // "Invoice attached" and the attachment that states the amount are one message. A long
  // reading is cut at its end, so the two stay together, at the place of the better one. At most
  // three move up, or one mail with ten attachments would fill the top of the reading alone.
  const messages = new Map();
  ordered.forEach((item, i) => {
    const key = item.doc.ref ? `${item.doc.source}:${String(item.doc.ref).split('#mime')[0]}` : i;
    const message = messages.get(key) || {at:i, read:0};
    messages.set(key, message);
    item.at = message.read++ < 4 ? message.at : i;
  });
  return ordered.sort((a,b) => a.at-b.at).map(item=>item.doc);
}

// Keep table boundaries before the route flattens the primary record for
// grounding. Oversized tables do not nominate a row from a partial inventory.
export function documentQuotationRows(value) {
  const rows=String(value || '').split(/\r?\n/).map(line=>line.trim()).filter(line=>/^\|.*\|$/.test(line));
  return rows.length<=128&&rows.every(row=>row.length<=2000)?rows:null;
}

export function documentQuotationLines(value) {
  const lines=String(value || '').split(/\r?\n/).map(text).filter(Boolean);
  return lines.length<=128&&lines.every(line=>line.length<=2000)?lines:null;
}

// A literal table-row question can nominate a quote, never a new financial
// assertion. Every other cell must match in order and exactly. Ambiguity across
// any readable primary records keeps the ordinary attributed reading.
function requestedTableRow(question, docs) {
  if (!/\bamount\b/i.test(question) || !/\b(?:row|transaction)\b/i.test(question)) return null;
  const rows = value => [...String(value || '').matchAll(/\|[^\r\n]+\|/g)].map(m=>m[0].trim());
  const queries = rows(question);
  if (queries.length !== 1) return null;
  const cells = row => row.slice(1,-1).split('|').map(text);
  const query = cells(queries[0]);
  const holes = query.map((cell,i)=>/^\[amount(?: to (?:verify|check|confirm))?\]$/i.test(cell)?i:-1).filter(i=>i>=0);
  if (holes.length !== 1 || query.length < 3) return null;
  const hole = holes[0];
  if (query.filter((cell,i)=>i!==hole && cell).length < 2) return null;
  const matches = [];
  for (const doc of docs) {
    const candidates=Object.hasOwn(doc,'quotation_rows')?doc.quotation_rows:documentQuotationRows(doc.snippet || doc.text);
    if (candidates===null || doc.selection?.state && doc.selection.state!=='unknown' ||
        doc.selection?.reason==='discovery_unavailable' || doc.read_complete!==true || doc.text_reliable!==true ||
        doc.retrieval_excerpts?.length || DOUBT.test(doc.title || '')) return null;
    for (const row of candidates) {
    const values = cells(row);
    if (values.length !== query.length || !query.every((cell,i)=>i===hole || cell===values[i])) continue;
    // Only a complete numeric currency cell can fill the requested amount.
      const eligible=currencyCell.test(values[hole]) && !booksReading(doc) &&
        (!(hasClaimContext(doc)||DOUBT.test(withoutTransport(sourceText(doc)))) || doc.source==='bank_activity'&&doc.source_kind==='bank_activity') &&
        sourceText({...doc,retrieval_excerpts:[]}).includes(text(row));
      if(!matches.some(match=>match.doc===doc&&match.row===row))matches.push({doc,row,eligible});
    }
  }
  return matches.length===1&&matches[0].eligible ? matches[0] : null;
}

// A quotation lead is a single source span, not a relevance-ranked financial
// assertion. Never use a free-text title (it may contain another amount), an
// out-of-page excerpt, a partial table or a competing identifier as its proof.
const moneyTokens = value => [...String(value).matchAll(new RegExp(`(?:\\b${LEAD_CURRENCY}\\s+|[$€£]\\s*)[+−-]?\\d[\\d,]*(?:\\.\\d+)?|[+−-]?\\d[\\d,]*(?:\\.\\d+)?\\s*(?:${LEAD_CURRENCY}|(?:US\\s+)?dollars?|euros?|pounds?|cents?)\\b`,'gi'))];
function namedInvoiceAmountClause(question, docs) {
  const named = /^What (?:amount is|is the amount) (?:printed|stated|listed|shown) (?:on|in) (?:the )?(.+ invoice)[?.]?$/i.exec(text(question));
  if (!named) return null;
  const matches = docs.filter(doc => text(doc.title).toLowerCase() === text(named[1]).toLowerCase());
  if (matches.length !== 1) return null;
  const doc = matches[0], primary = sourceText({...doc,retrieval_excerpts:[]});
  if (doc.read_complete !== true || doc.text_reliable !== true ||
      doc.selection?.state && doc.selection.state !== 'unknown' || doc.selection?.reason === 'discovery_unavailable' ||
      doc.retrieval_excerpts?.length || booksReading(doc) || moneyTokens(primary).length !== 1) return null;
  const header = `[${doc.title}] `;
  const clause = primary.startsWith(header) ? primary.slice(header.length) : primary;
  const title = text(doc.title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Admit a whole literal record, including its invoice/payment distinction.
  // No model claim or title overlap can nominate a figure; extra amounts,
  // qualifications, scale, table rows or competing records keep the full
  // coverage reading. This presentation decision never changes verification.
  const literal = new RegExp(`^The ${title} amount(?: due)? is (?:${LEAD_CURRENCY}\\s+|[$€£]\\s*)[+−-]?\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?\\.(?: This is an invoice, not a receipt\\.)?$`, 'i');
  return clause.length <= 1000 && literal.test(clause) && primary.includes(clause) ? {doc,clause} : null;
}
function requestedAmountClause(question, docs) {
  const namedInvoice = namedInvoiceAmountClause(question, docs);
  if (namedInvoice) return namedInvoice;
  const field = /\b(invoice|transaction|recorded|listed)\s+amount\b/i.exec(question)?.[1];
  if (!field) return null;
  const identifiers = value => new Set(text(value).toLowerCase().match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)+/gu) || []);
  const asked = [...identifiers(question)].filter(id => !/^\d{4}-\d{2}-\d{2}$/.test(id));
  if (!asked.length) return null;
  const named = docs.filter(doc => {
    const ids = identifiers(`${doc.title || ''} ${sourceText({...doc,retrieval_excerpts:[]})}`);
    return asked.every(id => ids.has(id));
  });
  if (named.length !== 1) return null;
  const doc = named[0], primary = sourceText({...doc,retrieval_excerpts:[]});
  if (doc.read_complete !== true || doc.text_reliable !== true ||
      doc.selection?.state && doc.selection.state !== 'unknown' || doc.selection?.reason==='discovery_unavailable' ||
      doc.retrieval_excerpts?.length || booksReading(doc) ||
      hasClaimContext(doc) || DOUBT.test(`${doc.title || ''} ${withoutTransport(sourceText(doc))}`)) return null;
  if (/\b(?:hundreds?|thousands?|millions?|billions?|trillions?|cents?|pence|scaled?|multipl(?:y|ier)|per|each)\b|\b0{3}s\b/i.test(`${doc.title || ''} ${sourceText(doc)}`)) return null;
  // Count every competing field claim before rejecting malformed or scaled
  // values. Filtering first would let one valid-looking value hide a rival.
  const label = new RegExp(`\\b${field}\\s+amount\\b`, 'gi');
  if ([...primary.matchAll(label)].length !== 1) return null;
  const lines = Object.hasOwn(doc,'quotation_lines') ? doc.quotation_lines : documentQuotationLines(doc.snippet || doc.text);
  if (!lines) return null;
  const sentence = lines.flatMap(line=>recordSentences(line)).find(clause => new RegExp(label.source,'i').test(clause));
  if (!sentence || sentence.length > 1000 || sentence.includes('|')) return null;
  const at = new RegExp(label.source,'i').exec(sentence).index;
  const decoration = sentence.slice(0,at).split(`[${doc.title}]`).join(' ').trim();
  if (decoration && !decoration.split(/\s+/).every(token => asked.includes(token.toLowerCase().replace(/[.]$/,'')))) return null;
  const clause = sentence.slice(at);
  const direct = new RegExp(`^${field}\\s+amount\\s*(?::|is\\b|was\\b)\\s*(?:${LEAD_CURRENCY}\\s+|[$€£]\\s*)[+−-]?\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?[.]?$`,'i');
  return direct.test(clause) && moneyTokens(clause).length === 1 && primary.includes(clause) ? {doc,clause} : null;
}

// Copy cells only from the standard monthly history layout. No sums,
// inferred zeroes, cross-document joins or promotion of the evidence grade.
function monthlySalesReading(question, used, asOf, salesDay) {
  if (!/^(?:compare )?net sales this month (?:vs\.?|versus|with) last month by store[?.]?$/i.test(text(question))) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(Date.parse(asOf))) return null;
  const current = salesDay.slice(0, 7) + '-01';
  const previous = new Date(Date.parse(current) - 86400000).toISOString().slice(0, 7) + '-01';
  const stores = new Set(), lines = [];
  for (const doc of used) {
    if (doc.date_source !== 'custom_api:fetched_date' || !/ sales by month$/i.test(doc.title)) continue;
    const store = doc.title.slice(0, -' sales by month'.length);
    const body = text(doc.snippet);
    if (doc.date_reliable !== true || String(doc.ts).slice(0,10) !== asOf ||
        doc.text_reliable !== true || doc.text_source !== 'native' || doc.read_complete !== true ||
        ['unresolved', 'superseded'].includes(doc.selection?.state) ||
        !/^[\p{L}\d][\p{L}\d &'.-]{0,79}$/u.test(store) || stores.has(store.toLowerCase()) ||
        !body.startsWith('[' + doc.title + '] ' + store + ' monthly sales history through ' + asOf + '. | period | net_sales | ')) return null;
    const cells = [];
    for (const date of [previous, current]) {
      const parts = body.split('| ' + date + ' | ');
      if (parts.length === 1) {
        cells.push(date.slice(0, 7) + ' missing');
        continue;
      }
      if (parts.length !== 2) return null;
      const amount = parts[1].split(' |')[0];
      if (amount.length > 32 || !currencyCell.test(amount)) return null;
      cells.push(date + ' ' + amount);
    }
    stores.add(store.toLowerCase());
    lines.push(store + ' ' + cells.join(', ') + ' [' + doc.n + '].');
  }
  if (!lines.length) return null;
  return 'Net sales for the two months ending in ' + salesDay.slice(0, 7) + ' from reports fetched on ' + asOf +
    ' UTC. This month is partial. Other stores may be missing. ' + lines.join(' ');
}

// Select only a unique, cited, fully read record. The complete reading and
// its evidence checks stay in coverage, including contrary material.
function citedRecord(readable, used, kind, title) {
  const matches = readable.filter(d => {
    const name = text(d.title).toLowerCase();
    return d.source_kind === kind && (kind === 'drive' ? name.replace(/\.txt$/, '') : name) === title.toLowerCase();
  });
  if (matches.length !== 1) return null;
  const doc = matches[0];
  if (!used.includes(doc) || doc.read_complete !== true || doc.text_source !== 'native' ||
      doc.text_reliable !== true || doc.retrieval_excerpts?.length ||
      doc.selection?.state && doc.selection.state !== 'unknown' ||
      doc.selection?.reason === 'discovery_unavailable') return null;
  const header = '[' + doc.title + '] ';
  const body = text(doc.snippet);
  return body.startsWith(header) ? { doc, body:body.slice(header.length) } : null;
}

const reportMonths = 'january february march april may june july august september october november december'.split(' ');
function reportMonth(period) {
  const [name, year] = period.toLowerCase().split(' ');
  const month = reportMonths.indexOf(name) + 1;
  return month ? year + '-' + String(month).padStart(2,'0') + '-01' : null;
}

function statementLead(question, readable, used) {
  const fee = /^according to the (.{1,90} fee) email, what is the ([a-z]+ \d{4}) fee\??$/i.exec(question);
  const event = /^when is the (.{1,90}) scheduled in drive\??$/i.exec(question);
  const subject = (fee || event)?.[1];
  if (!subject || !/^[\p{L}\d][\p{L}\d &'.-]*$/u.test(subject)) return null;
  const record = citedRecord(readable, used, fee ? 'gmail' : 'drive', subject);
  if (!record) return null;
  const {doc, body} = record;
  const prefix = 'The ' + subject + (fee ? ' is ' : ' is scheduled for ');
  if (!body.toLowerCase().startsWith(prefix.toLowerCase()) || !body.endsWith('.')) return null;
  const value = body.slice(prefix.length, -1);
  if (fee) {
    const suffix = ' for ' + fee[2];
    if (!reportMonth(fee[2]) || !value.toLowerCase().endsWith(suffix.toLowerCase()) ||
        !currencyCell.test(value.slice(0, -suffix.length))) return null;
  } else {
    const date = /^([A-Za-z]+) ([1-9]\d?), (\d{4})$/.exec(value);
    if (!date) return null;
    const month = reportMonth(date[1] + ' ' + date[3]);
    if (!month || Number(date[2]) > new Date(Date.UTC(+date[3], +month.slice(5,7), 0)).getUTCDate()) return null;
  }
  return 'As of ' + dateLabel(doc) + ', the requested record says: ' + markerSafe(JSON.stringify(body)) + ' [' + doc.n + '].';
}

// Read net_sales by column from the template reports. Never sum a mix of
// detail, subtotal and grand total rows, or substitute a different month.
function storeReportLead(question, readable, used, asOf) {
  const total = /^what were net sales across all stores in ([a-z]+ \d{4})\??$/i.exec(question);
  const series = /^show (?:me )?(.{1,80}) sales by month[.?]?$/i.exec(question);
  const single = /^how much did (.{1,80}) sell in ([a-z]+ \d{4})\??$/i.exec(question);
  if (!total && !series && !single) return null;
  const period = series ? null : reportMonth(total ? total[1] : single[2]);
  if (!series && (!period || period > asOf)) return null;
  const store = (series || single)?.[1];
  if (store && !/^[\p{L}\d][\p{L}\d &'.-]*$/u.test(store)) return null;
  const title = total ? period + ' sales across all stores' : store + ' sales by month';
  const record = citedRecord(readable, used, 'custom_api', title);
  if (!record) return null;
  const {doc, body} = record;
  if (doc.date_reliable !== true || String(doc.ts).slice(0,10) !== (total ? period : asOf) ||
      doc.date_source !== (total ? 'custom_api:period' : 'custom_api:fetched_date')) return null;
  const start = body.indexOf(' | ');
  if (start < 0 || !body.endsWith(' |')) return null;
  const intro = body.slice(0, start);
  const [header, divider, ...rows] = body.slice(start + 3, -2).split(' | | ').map(row => row.split(' | '));
  const fields = total ? 'store revenue_stream net_sales transactions units' : 'period net_sales transactions units';
  if (![fields, fields + ' puppies_sold'].includes(header.join(' ')) ||
      divider?.length !== header.length || !divider.every(cell => cell === '---') || !rows.length) return null;
  const column = header.indexOf('net_sales');
  if (rows.some(row => row.length !== header.length || !currencyCell.test(row[column]) ||
      !row.slice(column + 1).every(cell => /^\d+$/.test(cell)))) return null;
  if (total) {
    const grand = rows.filter(row => row[0] === 'Grand total');
    if (grand.length !== 1 || grand[0] !== rows.at(-1) || grand[0][1] !== 'all') return null;
    const amount = grand[0][column];
    const count = rows.filter(row => row[1] !== 'all').length;
    if (!count || intro !== period + ': net sales ' + amount + ' across ' + count + ' store and stream rows.') return null;
    return 'As of ' + dateLabel(doc) + ', the requested record says: ' + markerSafe(JSON.stringify(intro)) + ' [' + doc.n + '].';
  }
  if (intro.toLowerCase() !== store.toLowerCase() + ' monthly sales history through ' + asOf + '.' ||
      rows.some(([day], i) => !/^\d{4}-(0[1-9]|1[0-2])-01$/.test(day) || day > asOf || i && day <= rows[i-1][0])) return null;
  const selected = rows.filter(([day]) => !period || day === period);
  if (!selected.length) return null;
  const partial = selected.some(([day]) => day.slice(0,7) === asOf.slice(0,7)) ? ' This month is partial.' : '';
  return doc.title.slice(0, -' sales by month'.length) + ' net sales through ' + asOf + '.' + partial + ' ' +
    selected.map(([day, amount]) => day + ' ' + amount).join(', ') + ' [' + doc.n + '].';
}

// Rebuild a single-store lead from its numbered result for the acceptance
// boundary. Never authorize prose or a value merely because it has a marker.
export function verifiedStoreLead(lead, results, cited, window) {
  // Rebuild every cell, including any missing month, from numbered sources.
  // The UTC report day can overlap two local months. Require the exact range.
  if (lead.startsWith('Net sales for the two months ending in ') && window?.basis === 'question') {
    const rows = cited.map(n => ({ ...results[n-1], n }));
    const fetched = String(rows.find(row => row.date_source === 'custom_api:fetched_date')?.ts).slice(0, 10);
    const query = 'Compare net sales this month vs last month by store.';
    for (const now of [Date.parse(fetched), Date.parse(fetched) + 86399999]) {
      const expected = retrievalTimeWindow(query, { now, timeZone:window.time_zone });
      if (!expected || expected.timeZone !== window.time_zone ||
          expected.start !== Date.parse(window.from) || expected.end !== Date.parse(window.to) + 1) continue;
      const day = ownerMoneyDay(now, window.time_zone)?.day;
      return !!day && monthlySalesReading(query, rows, fetched, day) === lead;
    }
    return false;
  }
  const match = /^(.{1,80}) net sales through (\d{4}-\d{2}-\d{2})\. (?:This month is partial\. )?(\d{4})-(\d{2})-01 .+ \[(\d+)\]\.$/.exec(lead);
  if (!match || !cited.includes(+match[5])) return false;
  const [, store, asOf, year, month] = match;
  const records = results.map((row, i) => ({ ...row, n:i+1 }));
  const used = [records[+match[5]-1]];
  return storeReportLead('Show me ' + store + ' sales by month', records, used, asOf) === lead ||
    storeReportLead('How much did ' + store + ' sell in ' + reportMonths[Number(month)-1] + ' ' + year, records, used, asOf) === lead;
}

function documentReadingLead(question, readable, used, requested, asOf, salesDay) {
  const fact = statementLead(text(question), readable, used) || storeReportLead(text(question), readable, used, asOf);
  if (fact) return fact;
  const sales = monthlySalesReading(question, used, asOf, salesDay);
  if (sales) return sales;
  if (requested && used.includes(requested.doc) && moneyTokens(requested.row).length === 1) {
    const date = /\b\d{4}-\d{2}-\d{2}\b/.test(requested.row) ? '' : `As of ${dateLabel(requested.doc)}, `;
    return `${date}${date ? 'the' : 'The'} requested row says: ${markerSafe(JSON.stringify(requested.row))} [${requested.doc.n}].`;
  }
  // Failure to isolate an explicitly asked row is not permission to answer
  // a document-level field instead.
  const amount = /\|/.test(question) ? null : requestedAmountClause(question, readable);
  if (amount && used.includes(amount.doc))
    return `As of ${dateLabel(amount.doc)}, the requested record says: ${markerSafe(JSON.stringify(amount.clause))} [${amount.doc.n}].`;
  // A sales table can be the strongest search hit for a location's P&L.
  // Keep its attribution below without treating gross receipts as earnings.
  if (/\b(?:p\s*&\s*l|profit(?:s|ability)?)\b/i.test(question) &&
      used.some(doc => /\bnet[ _]sales\b/i.test(doc.snippet || '')) &&
      !used.some(doc => /\b(?:expenses?|profit|net income|costs?)\b/i.test(doc.snippet || ''))) {
    return 'These records show sales. I still need the related costs and expenses to verify profit.';
  }
  return /\bamount\b/i.test(question)
    ? DOCUMENT_AMOUNT_NO_MATCH
    : DOCUMENT_READING_NO_MATCH;
}

export function renderDocumentAttribution(attribution, likely) {
  const { n, date, title, quotation, excerpts } = attribution;
  // Source brackets must never become citation markers.
  const quote = value => markerSafe(JSON.stringify(value));
  const main = `${likely ? 'Likely relevant: ' : ''}As of ${date}, the record "${markerSafe(title)}" says: ${quote(quotation)} [${n}].`;
  return [main, ...excerpts.map(span =>
    `An additional retrieved excerpt from the same record says: ${quote(span)} [${n}].`)].join('\n');
}

export const DOCUMENT_RECONCILIATION_HEADINGS = Object.freeze({
  newer: 'Newer retrieved records were not cited in the draft:',
  alongside: 'Retrieved records that are not provably older, or that name the same subject, were not cited in the draft:',
});
export const DOCUMENT_AMOUNT_NO_MATCH = 'The dated excerpts below show what the records say. I could not match one amount to this question.';
export const DOCUMENT_READING_NO_MATCH = 'The retrieved records provide dated statements below; which statement applies to this question remains unverified.';

export function documentReconciliationReference(doc) {
  return `"${markerSafe(documentResultTitle(doc.title))}" (${dateLabel(doc)}) [${doc.n}]; its statement is included above.`;
}

const missingFor = (gap, docs) => {
  // Search diagnostics contain model instructions, never owner evidence copy.
  if (gap.type === 'no_results') return 'A record matching the requested details.';
  if (gap.type === 'search_unavailable') return 'A completed search over the requested sources and periods; matching records may still be missing.';
  if (gap.missing) return gap.missing;
  const source = gap.source || gap.source_name || '';
  // The search diagnostics describe how matches were scored. The coverage
  // section needs only what was found and what remains unverified.
  if (gap.type === 'thin_coverage' && gap.count) return `Only ${gap.count} source${gap.count === 1 ? '' : 's'} matched.`;
  if (gap.type === 'single_corpus' && source) return `All matches came from ${source}. Other sources may disagree.`;
  if (gap.type === 'provenance_unknown') return 'I could not verify whether the matching records came from independent sources.';
  if (gap.type === 'derived_evidence') return 'Some matches repeat information from other records.';
  if (/conflict/.test(gap.type || '')) return 'Owner confirmation reconciling the dated records that disagree.';
  if (/money|ledger/.test(gap.type || '')) return 'Matching bank rows for the requested payer, account and period; document terms alone do not prove payment.';
  if (/tax/.test(gap.type || '')) return 'The exact entity, year, filing type and a readable copy of the requested filing.';
  if (/time|date/.test(gap.type || '')) return 'A verified event date and time zone for the requested period.';
  if (/read|text|ocr|scanned/.test(gap.type || '')) return `A complete reliable reading of ${docs.length ? documentRecordReferences(docs.map(d => d.n)) : 'the matching records'}.`;
  return `Complete relevant coverage${source ? ` for ${source}` : ''}; resolve: ${gap.detail || gap.type || 'the reported gap'}`;
};

const CONNECTOR_GAP_TYPES = new Set([
  'source_unregistered', 'sync_broken', 'sync_review', 'sync_in_progress',
  'refresh_unscheduled', 'never_synced', 'coverage_stale', 'history_unproven', 'coverage_unavailable',
]);
export const isConnectorGap = gap => gap?.reason_code !== "unread_inputs" && CONNECTOR_GAP_TYPES.has(gap?.type);

const PRIVATE_DOCUMENT_GAP_TYPES = new Set([
  'search_unavailable',
  'connector_transport_incomplete', 'connector_read_incomplete', 'connector_answer_service',
  'anthropic_key_missing', 'query_timeout', 'read_budget',
  'sensitive_documents_withheld', 'sensitive_screening_incomplete',
]);
export const isPrivateDocumentGap = gap => isConnectorGap(gap) || PRIVATE_DOCUMENT_GAP_TYPES.has(gap?.type);

export function documentConnectorCoverageLine(kind) {
  const label = kind === 'gmail' || kind === 'imap' ? 'email' : kind === 'drive' ? 'Drive' : kind === 'calendar' ? 'calendar' : null;
  return label
    ? `For now, I'm using the saved records I can check while your ${label} coverage is being confirmed.`
    : "For now, I'm using the saved records I can check while coverage for this question is being confirmed.";
}

// What this answer can miss, not the state of Drive: that one has its own sentence (source-state.js).
export function driveLoadingNote(gaps) {
  return gaps.some(gap => gap.type === 'coverage_stale' && gap.reason_code === DRIVE_CHECKPOINT_PENDING)
    ? 'Not all files from Google Drive are here yet. Some may be missing from this answer.' : null;
}

// Mail and calendar share a provider but refresh independently.
export function mixedOutlookCoverageNote(gaps, used) {
  return gaps.some(gap => gap.source === 'outlook' && gap.type === 'sync_broken' && isConnectorGap(gap)) &&
    used.some(doc => doc.source === 'outlook') && used.some(doc => doc.source === 'outlook-calendar')
    ? 'I could not refresh Outlook mail, so newer messages may be missing.' : null;
}

function connectorCoverageNote(gaps, used, question, requestedSource, coverage) {
  const outlookNote = mixedOutlookCoverageNote(gaps, used);
  if (outlookNote) return outlookNote;
  const currentOrComplete = /\b(?:all|any|complete|current|currently|latest|newest|recent|still|today|yet|this (?:week|month)|last (?:week|month)|upcoming)\b/i.test(question);
  const named = {
    gmail: /\b(?:gmail|e-?mails?(?! addresses?\b)|inbox|mailbox)\b/i,
    imap: /\b(?:e-?mails?(?! addresses?\b)|inbox|mailbox)\b/i,
    drive: /\b(?:google drive|(?:in|from|on|search) (?:my |the )?drive)\b/i,
    calendar: /\bcalendar\b(?!\s+(?:year|month|days?)\b)/i,
  };
  // With no hit there is no citation to establish relevance. Require an
  // explicit search location so a mention in another source stays quiet.
  // "In Gmail about Google Drive" selects mail. The topic by itself
  // does not add another connector. Keep later explicit locations intact.
  const scoped = question.replace(/\b((?:in|from|on|search|check) (?:my |the )?(?:gmail|inbox|calendar|google drive|drive|onedrive|imessage|local folders?|granola|store sales|bank activity)) (?:about|regarding) (?:my |the )?(?:gmail|calendar|google drive)\b/gi, '$1');
  const locations = {
    microsoft: [/\b(?:in|on|from|search|check) (?:my |the )?onedrive\b/i, 'OneDrive'],
    imessage: [/\b(?:in|from|search|check) (?:my |the )?imessages?\b/i, 'iMessage'],
    upload: [/\b(?:in|from|search|check) (?:my |the )?local folders?\b/i, 'your local folders'],
    granola: [/\b(?:in|from|search|check) (?:my |the )?granola\b/i, 'Granola'],
    custom_api: [/\b(?:in|from|search|check) (?:my |the )?store sales\b/i, 'your store sales'],
    bank_activity: [/\b(?:in|from|search|check) (?:my |the )?(?:bank activity|simplefin|plaid)\b/i, 'your bank activity'],
  };
  const location = kind => Object.hasOwn(locations,kind) && locations[kind][0].test(question) ? locations[kind][1] : null;
  const sources = coverage?.sources || [];
  const relevant = gaps.filter(gap => {
    if (!isConnectorGap(gap)) return false;
    const cited = used.some(doc => doc.source === gap.source);
    if (gap.reason_code === 'gmail_attachment_progress') {
      return requestedSource ? gap.source === requestedSource :
        cited || named.gmail.test(scoped) || /\battachments?\b/i.test(question) || (!used.length && !sources.length);
    }
    if (cited && gap.reason_code === DRIVE_CHECKPOINT_PENDING) return !requestedSource || gap.source === requestedSource;
    if (requestedSource && gap.source) return gap.source === requestedSource && (currentOrComplete || !cited);
    const kind = sources.find(source => source.name === gap.source)?.kind;
    if ((location(kind) || (Object.hasOwn(named, kind) && named[kind].test(scoped))) && (currentOrComplete || !cited)) return true;
    if (currentOrComplete && cited) return true;
    // Older replies may lack source attribution. A wholly unread search can
    // still have a question-wide coverage gap.
    return !used.length && (!gap.source || !sources.length);
  });
  if (!relevant.length) return null;
  const names = new Set(relevant.map(gap => gap.source));
  const files = relevant.find(gap => gap.reason_code === 'gmail_attachment_progress');
  if (files) {
    const other = driveLoadingNote(relevant) || (names.size > 1 ? documentConnectorCoverageLine(null) : null);
    return [files.missing, other].filter(Boolean).join(' ');
  }
  const kind = names.size === 1 && sources.find(source => names.has(source.name))?.kind;
  const from = location(kind);
  if (from) return `Some records from ${from} may be missing from this answer.`;
  return driveLoadingNote(relevant) || documentConnectorCoverageLine(kind);
}

function documentFallbackReason({ rung, written, connectorNote, gaps, degraded, searchComplete, screenedCount, failures, cleaned }) {
  if (gaps.some(gap => gap.type === 'connector_transport_incomplete')) return 'document_transport_incomplete';
  if (gaps.some(gap => gap.type === 'connector_answer_service')) return 'document_check_unavailable';
  if (!searchComplete || degraded) return 'document_search_incomplete';
  if (rung === 4) {
    if (screenedCount) return 'document_records_set_aside';
    if (connectorNote) return 'document_source_coverage';
    return 'document_no_readable_match';
  }
  if (!written) {
    if (failures.some(check => check.unreadable || check.error || check.reason_code === 'answer_check_unavailable')) {
      return 'document_check_unavailable';
    }
    if (failures.length) return 'document_check_incomplete';
    return cleaned.body ? 'document_draft_unverified' : 'document_draft_missing';
  }
  if (connectorNote) return 'document_source_coverage';
  if (screenedCount) return 'document_records_set_aside';
  return undefined;
}

const UNREAD_PARTS_MISSING = 'could not be read, so anything written there is missing from this answer.';

// Only collapse reading diagnostics. A quoted amount, a numbered citation or
// a specific money qualification must never be rewritten as a generic gap.
// Acceptance independently rebuilds this line from the same full evidence.
export function documentGapSummary(missing, gaps, docs, mailGap = null) {
  const figure = /\p{Sc}|\b(?:USD|CAD|EUR|GBP|AUD|JPY|CHF|NZD|CNY|INR|dollars?|euros?|pounds?|yen|cents?)\b|\[\d+\]/iu;
  if (missing.some(line => figure.test(line) || /(?:exact figure|heading .+scale|reconcile the answer with)/i.test(line)) ||
      gaps.some(gap => /ledger|money|bank|payment|tax|duplicate|cancel/.test(gap?.type) ||
        (gap?.reason_code !== 'unread_inputs' && gap?.type !== 'keyword_only_indexing' &&
          !isConnectorGap(gap) && /\d/.test(gap?.missing || gap?.detail)))) return null;
  // Unrelated gaps must retain their own missing evidence, even if they
  // contain no figures (for example, an uncertain date or a repeated record).
  if (gaps.some(gap => !isConnectorGap(gap) && gap?.reason_code !== 'unread_inputs' &&
      !['keyword_only_indexing', 'search_unavailable'].includes(gap?.type))) return null;
  const unread = gaps.some(gap => gap?.reason_code === 'unread_inputs' &&
    missing.includes(gap.missing || gap.detail));
  const partial = missing.filter(line => /^The remaining readable text of cited records? \d/.test(line));
  const indexing = gaps.some(gap => gap?.type === 'keyword_only_indexing');
  // An indexing notice by itself cannot replace an independent evidence
  // check (for example, a cancelled event or a disputed effective date).
  if (!unread && (partial.length < 2 || gaps.some(gap => !isConnectorGap(gap) && gap?.type !== 'keyword_only_indexing') ||
      docs.some(doc => doc.text_reliable !== true || doc.date_reliable !== true))) return null;
  // Keep the exact citation list when the stored text itself was bounded.
  const bounded = missing.find(line => /^Cited records? [\d, and]+ (?:was|were) only partly read\.$/.test(line));
  const conflict = gaps.some(gap => /conflict/.test(gap?.type)) ||
    missing.some(line => /reconcile|disagree|conflicting/i.test(line));
  const limitation = unread ? 'Some files could not be fully read' : 'Only part of the cited text was read';
  const effect = missing.some(line => /^A completed search/.test(line)) ? 'the search is incomplete'
    : conflict ? 'the records still need to be reconciled'
    : indexing ? 'search may miss other wording' : 'this answer may miss details';
  return [mailGap, bounded, ...missing.filter(line => line.endsWith(UNREAD_PARTS_MISSING)),
    `${limitation}, and ${effect}. Any financial impact is unknown.`].filter(Boolean).join(' ');
}

export function documentAnswerFooter({ read, retrieved, sources, dates, missing, rung, reading, summary }) {
  const coverage = `Read ${read} of ${retrieved} retrieved records from ${sources.join(', ') || 'sources unverified'}, dated ${dates.join(', ') || 'dates unverified'}.`;
  return `\n\nCoverage: ${coverage}${reading ? `\nWhat it read:\n${reading}` : ''}\nMissing or counted twice: ${summary || missing.join(' ') + ' Any monetary impact or duplicate amount is unknown unless stated in the quoted records.'}\nEstimates: ${rung === 1 ? 'The cited statements are record evidence; present status and completeness remain unverified.' : 'Likely record relevance; attributed statements are not confirmation of your identity, present status or bank payment.'}\nHow to check: ${read ? 'Open the cited originals and reconcile their dates, subjects and figures' : 'Complete the source search and read the matching originals'}.`;
}

export const smokeSearchGap = 'Independent verification and a complete search of the relevant source periods.';
// Codes originate at Worker decisions. The associated reason is the same
// Worker-written text retained on the diagnostic gate.
const reviewedCheckGaps = new Set([
  'missing_citations', 'unavailable_citations', 'model_no_support', 'verifier_unreadable',
  'synthesis_incomplete', 'unapproved_citations', 'tax_scope_mismatch', 'tax_text_unreadable',
  'missing_owner_link', 'nonfinal_legal_source', 'current_status', 'operative_conflict',
  'operative_superseded', 'operative_not_cited', 'operative_not_used', 'operative_repeated_superseded',
  'newer_conflict', 'quickbooks_observed_required', 'quickbooks_money', 'no_surviving_citation',
  'money_recall', 'money_veto', 'temporal_veto', 'tax_scope_assumed', 'answer_check_unavailable',
]);

export function smokeFooterFacts(citations, retrieved, rung, gaps = []) {
  if (!Array.isArray(citations) || !Number.isSafeInteger(retrieved) || retrieved < citations.length ||
      !citations.every(row => Number.isSafeInteger(row?.n) && row.n > 0 &&
        typeof row.source === 'string' && /^[a-z0-9][a-z0-9_.-]*$/iu.test(row.source) &&
        /^(?:date unverified|\d{4}-\d{2}-\d{2}(?: \(date unverified\))?)$/u.test(dateLabel(row)))) return null;

  const sources = [...new Set(citations.map(row => row.source))];
  const dates = [...new Set(citations.map(dateLabel))];
  const missing = [];
  if (rung === 4) missing.push('A readable matching record and a completed evidence check.');
  else if (rung !== 1) missing.push('A completed evidence check linking the quoted record to the original claim.');
  const gapTypes = new Set(Array.isArray(gaps) ? gaps.map(gap => gap?.type) : []);
  if (gapTypes.has('history_unproven')) missing.push('A confirmed complete history sweep for the connected sources.');
  if (gapTypes.has('coverage_unavailable')) missing.push('A completed source coverage check.');
  if (gapTypes.has('keyword_only_indexing')) missing.push('Complete meaning-based search coverage. This reading uses keyword evidence.');
  if (gapTypes.has('vector_unavailable')) missing.push('A completed meaning-based search. Keyword evidence remains available.');
  if (dates.some(date => date.includes('unverified'))) missing.push('Verified dates for the dated source coverage.');
  if (retrieved > citations.length) missing.push('A complete reading of the remaining retrieved records.');
  for (const row of citations) {
    if (row.read_coverage?.source_complete === false || row.text_reliable === false) {
      missing.push('The remaining readable text of ' + documentRecordReference(row.n) + '.');
    }
    if (citations.length > 1) missing.push('Reconcile the answer with ' + documentRecordReference(row.n) + ' (' + dateLabel(row) + ').');
  }
  missing.push(smokeSearchGap);
  return { sources, dates, missing };
}

// The redundant wire copy detects corruption. Only citation facts supply the
// coverage and missing-evidence prose.
export function renderInstallSmokeAnswer(contract, citations, gaps) {
  const proof = contract?.smoke_reading;
  if (contract?.kind !== 'document' || contract.version !== 1 ||
      ![1, 2, 3, 4].includes(contract.rung) || typeof proof?.claim !== 'string') return null;
  const facts = smokeFooterFacts(citations, contract.retrieved_count, contract.rung, gaps);
  if (!facts || contract.read_count !== citations.length) return null;
  const matches = Object.keys(facts).every(key => JSON.stringify(proof[key]) === JSON.stringify(facts[key]));
  return { answer: proof.claim + documentAnswerFooter({ ...facts, read: citations.length,
    retrieved: contract.retrieved_count, rung: contract.rung }), matches, missing: facts.missing };
}

export function installSmokeConfidenceCeiling(contract, citations) {
  if (citations.some(row => !row || typeof row !== 'object')) return 0;
  const rubric = computeAnswerConfidence({ approvedDocs: citations });
  const rungCeiling = { 1: 89, 2: 89, 3: 69, 4: 30 }[contract?.rung] ?? 0;
  return Math.min(rubric.percent, rungCeiling);
}

/** The only document answer boundary. A veto changes attribution and certainty,
 * never erases a record's readable statement. Defaults are incomplete; High
 * requires affirmative evidence, and search failure is never an absence claim.
 * Authorization and credential screening must happen before this function.
 */
export function finalizeDocumentAnswer({ question = '', draft = null, docs = [], approvedDocs = [],
  checks = [], gaps = [], degraded = null, searchComplete = false, retrievedCount = docs.length,
  screenedCount = 0, coverage = null, requestedSource = null, handoff = null, deterministicDraft = null, notice = null,
  verifiedPassageDraft = null, mail = null,
  sourceClaims = null, sourceBoundDraft = null,
  asOf = new Date(Date.now()).toISOString().slice(0,10), salesDay = asOf } = {}) {
  if (handoff) {
    const answer = typeof handoff.answer === 'string' && handoff.answer.trim() ? handoff.answer
      : 'No bank rows have been read for this question. Read the available accounts and requested period, then report the observed figure with the missing coverage.';
    return {...handoff,answer,answer_contract:{version:1,kind:'bank_handoff'}};
  }
  if (docs.some(d=>d.selection?.reason==='discovery_unavailable')) gaps=[...gaps,{
    type:'successor_discovery_incomplete',detail:'Related-record discovery did not complete; a newer applicable record remains unverified.',
    missing:'A completed authorized correction, thread and family discovery read for the cited records.'}];
  let selectionCeiling=100;
  const unresolved = docs.filter(d => d.selection?.state === 'unresolved');
  if (unresolved.length) {
    // Discovery cannot approve either side of a claim conflict. Retain both
    // dated statements and the exact reconciliation gap even if a checker
    // approves the stale draft. No bank arithmetic uses this document branch.
    gaps = [...gaps,{type:'newer_record_conflict',
      detail:'A newer related record was discovered. Its applicability to the exact claim remains unresolved.',
      missing:'Read and reconcile the newer related record against this exact claim, its effective date and operative clauses.'}];
    selectionCeiling=cleanDraft(draft,docs).ceiling;
    draft = null;
    deterministicDraft = null;
  }
  const readable = docs.filter(d => sourceText(d));
  // Every quote in this reading shares one bound (see READING_QUOTE_CHARS).
  const quoteLimit = quoteLimitFor(readable.length);
  const quote = (d, likely = false) => renderDocumentAttribution(documentAttribution(d, question, quoteLimit), likely);
  const renderQuotes = (records, likely = false) => questionOrderedRecords(records, question, new Set(citationNumbers(draft)))
    .map(doc=>quote(doc,likely)).join('\n');
  const annotated = cleanDraft(draft, docs);
  const candidate = cleanDraft(sourceBoundDraft, docs);
  // Worker-added scope and spelling notes are metadata, not model claims. Only a
  // positively span-bound prose prefix may omit it during admission; failed
  // bindings keep the previous complete path, including its confidence ceiling.
  const prefixGrounding = candidate.body && annotated.body.startsWith(candidate.body + '\n\n') &&
    sourceBoundProse(answerSentences(candidate.body), sourceClaims, docs, question);
  const cleaned = prefixGrounding ? { ...candidate, ceiling: Math.min(candidate.ceiling, annotated.ceiling) } : annotated;
  cleaned.ceiling=Math.min(cleaned.ceiling,selectionCeiling);
  const failures = checks.filter(check => check?.supported !== true || check?.complete !== true);
  let rung = 3, answer = '', used = [];
  const sentences = answerSentences(cleaned.body);
  const usable = cleaned.body && !documentAnswerHasRefusal(cleaned.body) && sentences.some(s => /\[\d+\]/.test(s));
  const provenance = documentFigureProvenance({question,draft:cleaned.body,docs,
    hasFigure:value=>figures(value).length>0,asOf,searchComplete,retrievedCount});
  // A checker can approve a refusal or an unsupported paraphrase. Admission
  // needs a positive source-bound statement, rather than a refusal blacklist.
  // Other prose becomes an attributed quote, preserving the actual figures.
  const groundingContext = { question, claimText:cleaned.body, verifiedClauses:provenance.verifiedClauses,
    claims:new Set(sentences.map(sentence => exactClause(claimBody(sentence).body))) };
  const grounding = sentences.map(sentence => claimGrounding(sentence, docs, groundingContext));
  // Exact: every claim is a case-sensitive clause of each record it cites.
  // Grounded: also full consumption, a plain title and no naming record.
  const exactDraft = sentences.length > 0 && grounding.every(g => g.exact) && sentences.every(s => supportedFigures(s, docs));
  const groundedDraft = exactDraft && grounding.every(g => g.grounded);
  const passageCheck = checks.find(check => check?.method === 'document_passages' && check.supported === true);
  const partialPassage = passageCheck?.partial === true;
  const passageDraft = usable && verifiedPassageDraft === cleaned.body && passageCheck && approvedDocs.length > 0 &&
    failures.every(check => check === passageCheck && partialPassage) &&
    !docs.some(doc => doc.selection?.reason === 'discovery_unavailable') &&
    !provenance.checks.some(check => !check.proven && ['source_clock', 'exclusive_consistency'].includes(check.check));
  const boundGrounding = usable ? prefixGrounding || sourceBoundProse(sentences, sourceClaims, docs, question) : null;
  const sourceBoundAnswer = Boolean(boundGrounding) && !provenance.checks.some(check =>
    !check.proven && ['source_clock', 'exclusive_consistency'].includes(check.check));
  // The books readers bind account, observation time and amount without a
  // model. Their reviewed formatting is not a verbatim document clause.
  // Only the exact internally produced draft may use this admission; all
  // shared checks must still pass before rung 1 is available.
  const safeDraft = usable && (groundedDraft || sourceBoundAnswer || typeof deterministicDraft === 'string' && deterministicDraft === cleaned.body);
  if (safeDraft && checks.length > 0 && failures.length === 0 && approvedDocs.length) {
    rung = 1; answer = cleaned.body; used = docs.filter(d => citationNumbers(answer).includes(d.n));
  } else if (passageDraft) {
    rung = 1; answer = cleaned.body; used = approvedDocs;
  } else if (usable && (safeDraft || exactDraft) && checks.length > 0 && (failures.length || !groundedDraft) &&
      !failures.some(c => c.unreadable || c.error)) {
    rung = 2;
    // A failed subject, date or money check, or a record the claim does not
    // consume, cannot be repaired by prefixing the draft with "the record
    // says". Quote the actual cited record, with its context.
    used = readable.filter(d => citationNumbers(cleaned.body).includes(d.n));
    answer = renderQuotes(used);
  }
  if (!answer && readable.length) {
    rung = 3; used = readable;
    answer = renderQuotes(used,true);
  }
  const unreadConnectorNote = !answer && !mail?.footer ? connectorCoverageNote(gaps, [], question, requestedSource, coverage) : null;
  if (!answer) {
    const sources = (coverage?.sources || []).map(s => s.name || s.source).filter(Boolean);
    const labels = [...new Set(sources)].join(', ') || 'the requested sources (source inventory unverified)';
    const through = (coverage?.sources || []).filter(s => s.last_ingest_at).map(s => `${s.name}: ${s.last_ingest_at}`).sort().join(', ') || 'dates unverified';
    rung = 4;
    answer = retrievedCount === 0 && searchComplete && !unreadConnectorNote
        ? `Not found in 0 records returned by this search from ${labels}, read through ${through}.`
        : screenedCount > 0
          ? DOCUMENT_SET_ASIDE_EMPTY
          : `The available reading contains no readable matching statement. ${retrievedCount} record(s) were returned; ${searchComplete ? 'their missing text is unverified' : 'the search is incomplete and matching records may be missing'}.`;
    // A route that read nothing says why first; it is also a named gap.
    if (typeof notice === 'string' && notice.trim()) answer = `${notice.trim()} ${answer}`;
  }

  const deductions = [];
  // A deduction counts once per key; the key is its reason unless stated.
  const counted = new Set();
  const add = (reason, missing, amount = 8, key = reason, presentation) => {
    if (counted.has(key)) return;
    counted.add(key);
    deductions.push({ reason, missing, amount, ...presentation });
  };
  // Per-record deductions name records by citation number, but still count
  // once per record identity as they did when the title named them (title,
  // and date where the reason states one): the same deductions as before,
  // so the wording change cannot move confidence. Records sharing that
  // identity are named together.
  const addPerRecord = (records, identity, reason, missing) => {
    const groups = new Map();
    for (const d of records) {
      const key = identity(d);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(d);
    }
    for (const [key, group] of groups) {
      const numbers = group.map(d => d.n);
      const names = documentRecordReferences(numbers);
      add(reason(names, new Set(numbers).size > 1, group[0]), missing(names, group[0]), 8, key);
    }
  };
  const partialCheck = failures.some(check => check.partial === true);
  for (const check of failures) {
    // The verdict can lower confidence. Its free prose cannot explain a gap.
    const unavailable = Boolean(check.error || check.unreadable);
    if (reviewedCheckGaps.has(check.reason_code)) {
      const reason = gaps.find(gap => gap.reason === check.reason && gap.detail)?.detail || check.reason;
      add(`Check incomplete: ${reason}.`, `Evidence resolving this check: ${reason}.`, 12);
      continue;
    }
    const explanation = unavailable ? 'The evidence check was unavailable.' : partialCheck
      ? 'The evidence check confirmed only part of the requested information.'
      : 'The evidence check did not confirm every claim.';
    const missing = check === passageCheck ? 'The remaining requested details in the original records.'
      : unavailable ? 'A completed evidence check to replace the unavailable verification.'
      : partialCheck ? (SIGNATURE_QUESTION.test(question)
        ? 'Original signature evidence for the requested signatories or signing date.'
        : 'The original records covering the remaining requested details.')
      : 'A completed evidence check against the original records.';
    add(explanation, missing, 12,
      unavailable ? 'check_unavailable' : 'check_incomplete');
  }
  // A direct link in email is evidence for the message only. Do not fetch
  // it or imply that a separate copy is absent elsewhere in the corpus.
  if (!mail && /\b(?:links?|linked|pdf|spreadsheet|attachments?|document)\b/i.test(question) &&
      !gaps.some(gap => gap.type === 'mail_link_unread') &&
      used.some(doc => (doc.source === 'gmail' || doc.source_kind === 'gmail' || doc.metadata?.extracted_as === 'gmail') &&
        !doc.metadata?.attachment && !String(doc.source_id || '').includes('#mime') &&
        /https?:\/\/[^\s/?#]+\/[^\s?#]*\.(?:pdf|xlsx?|docx?|csv|pptx?|zip|heic)(?=[?#]|[),.;]*(?:\s|$))/i.test(sourceText(doc)))) {
    gaps = [...gaps, { type: 'mail_link_unread', detail: 'The email points to a separate file.',
      missing: 'I read the email but did not open the linked file. Its contents need a separate check.' }];
  }
  for (const gap of gaps) {
    const reason = gap.detail || `Coverage gap: ${gap.type}.`;
    const presentation = isConnectorGap(gap) ? { connector: true }
      : gap.type === 'no_results' || isPrivateDocumentGap(gap) ? { private_detail: true } : undefined;
    add(reason, missingFor(gap, used), 8, reason, presentation);
  }
  const partlyRead = used.filter(d => d.read_complete !== true || d.text_source === 'ocr_partial' || d.text_reliable !== true ||
    d.read_coverage?.unread_parts);
  // The identity is the reason this deduction had, with its old fallback label.
  const partlyReadTitle = d => booksReading(d)?.unsafe ? 'QuickBooks record (party label unverified)' : d.title || 'Untitled record';
  addPerRecord(partlyRead, d => `The record "${partlyReadTitle(d)}" was only partly read or its text is unverified.`,
    (names, many) => `${sentenceStart(names)} ${many ? 'were' : 'was'} only partly read or ${many ? 'their' : 'its'} text is unverified.`,
    names => `The remaining readable text of ${names}.`);
  // A draft that is not grounded never states its figure at High. Each doubt
  // is named; paraphrase keeps its existing single deduction below.
  // A deterministic books reading binds each provider entity and its latest
  // observation from structured fields. Other structured provider records
  // are other entities, not free text that could qualify the claim; they keep
  // the strictly-newer rule only.
  const draftCitedDocs = readable.filter(d => citationNumbers(cleaned.body).includes(d.n));
  const providerRecord = d => d.source_kind === 'quickbooks';
  const structuredAnswer = typeof deterministicDraft === 'string' && deterministicDraft === cleaned.body &&
    draftCitedDocs.length > 0 && draftCitedDocs.every(providerRecord);
  const unproved = provenance.checks.filter(check=>!check.proven);
  const exclusiveUnproved = unproved.some(check=>check.check==='exclusive_consistency');
  // Showing an omitted contrary record must not turn extra copies into a
  // higher score. Retain the original reading's data-derived ceiling.
  const exclusiveCeiling = exclusiveUnproved ? computeAnswerConfidence({approvedDocs:used,claim:cleaned.body}).percent : 100;
  if (!passageDraft) for (const check of unproved) add(check.reason,check.missing,0);
  const structuredOther = d => structuredAnswer && providerRecord(d);
  const doubts = usable ? [...grounding, ...(boundGrounding || [])].flatMap(g => g.doubts)
    .filter(d => (passageDraft ? d.kind === 'dispute' : d.kind !== 'paraphrase') && !(d.doc && structuredOther(d.doc))) : [];
  const doubtMissing = {
    figure:'The exact figure, unit and letter case as the source record states them.',
    qualified:'Confirm whether the qualified statement applies to the question.',
    context:"Confirm whether the record's other statements qualify, retract or replace the claim.",
    title:"Applicable source terms and authority establishing whether the record's title qualifies the claim.",
    dispute:'Reconcile the records that state different figures or doubts for the same field.',
  };
  for (const d of doubts) add(d.reason, doubtMissing[d.kind], 0);
  for (const d of used.filter(d => booksReading(d)?.unsafe)) add('The provider party label is unverified; only the recorded financial clause is quoted.', 'Confirm the account or party identity in the original books record.');
  // Uncited records: a record cannot be ignored unless it is provably older
  // than every cited record and names neither the claim's field nor a cited
  // record. Unknown and unreliable dates are not provably older.
  const draftCited = draftCitedDocs;
  // "Newer" reads the stated date (its label says when it is unverified);
  // "provably older" needs a reliable date.
  const day = d => { const t = Date.parse(recordObservation(d).ts || ''); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null; };
  const reliableDay = d => recordObservation(d).date_reliable === false ? null : day(d);
  const citedDays = draftCited.map(day).filter(Boolean).sort();
  const newestCited = citedDays.at(-1) ?? null;
  const isNewer = d => newestCited !== null && day(d) !== null && day(d) > newestCited;
  const notOlder = d => newestCited === null || reliableDay(d) === null || reliableDay(d) >= newestCited;
  const naming = new Set(grounding.flatMap(g => g.disputed));
  const uncited = draftCited.length ? readable.filter(d => !draftCited.includes(d)) : [];
  const newer = uncited.filter(isNewer);
  const alongside = rung === 3 ? [] : uncited.filter(d => !isNewer(d) && !structuredOther(d) &&
    (notOlder(d) || naming.has(d) || provenance.exclusiveRecords.has(d.n)));
  const others = [...newer, ...alongside];
  if (others.length) {
    if (passageDraft) rung = 2;
    const additional = others.filter(d=>!used.includes(d));
    if (additional.length) answer = renderQuotes(used);
    const line = d => additional.includes(d) ? quote(d) : documentReconciliationReference(d);
    if (newer.length) answer += `\n${DOCUMENT_RECONCILIATION_HEADINGS.newer}\n${newer.map(line).join('\n')}`;
    if (alongside.length) answer += `\n${DOCUMENT_RECONCILIATION_HEADINGS.alongside}\n${alongside.map(line).join('\n')}`;
    const reconcile = (names, d) => `Reconcile the answer with ${names} (${dateLabel(d)}).`;
    addPerRecord(newer, d => `Newer retrieved record "${d.title}" (${dateLabel(d)}) was not cited by the draft.`,
      (names, many, d) => `${sentenceStart(names)} (${dateLabel(d)}) ${many ? 'are' : 'is'} newer than the records the draft cited; the draft did not cite ${many ? 'them' : 'it'}.`, reconcile);
    addPerRecord(alongside, d => `Retrieved record "${d.title}" (${dateLabel(d)}) is not provably older than the cited records, or names the same subject, and was not cited by the draft.`,
      (names, many, d) => `${sentenceStart(names)} (${dateLabel(d)}) ${many ? 'are' : 'is'} not provably older than the records the draft cited, or ${many ? 'name' : 'names'} the same subject; the draft did not cite ${many ? 'them' : 'it'}.`, reconcile);
    used = [...new Set([...used,...others])];
  }
  // A long record quoted by selection is named: its unquoted sentences were
  // not checked against the answer. It is named by its citation number, not
  // its title: a title is source data, and "Payment 2024 receipts" or "Quote
  // for $5,000" in explanation text would read as a money figure.
  const attributedAnswer = rung !== 1 || others.length > 0 || unproved.length > 0 && !(sourceBoundAnswer || passageDraft);
  const partlyQuoted = attributedAnswer ? used.filter(d => sourceText(d) && !booksReading(d) && !quotedWhole(d, quoteLimit)) : [];
  for (const d of partlyQuoted) add(`Only part of ${documentRecordReference(d.n)} is quoted; its other sentences were not checked against the answer.`, `The complete text of ${documentRecordReference(d.n)} checked against the answer.`, 0);
  const base = computeAnswerConfidence({ approvedDocs: used, claim:cleaned.body });
  // The record itself marks what nobody could read. Name it first: a list or
  // a total taken from the rest is short by whatever is written there.
  const unread = [...new Set(used.map(d => d.read_coverage?.unread_parts).filter(Boolean))].map(parts =>
    ({ parts, names: documentRecordReferences(used.filter(d => d.read_coverage?.unread_parts === parts).map(d => d.n)) }));
  base.basis.splice(1, 0, ...unread.map(({ parts, names }) =>
    `${sentenceStart(names)} ${names.includes('records') ? 'were' : 'was'} read without ${parts}`));
  base.missing = [...unread.map(({ parts, names }) => `${sentenceStart(parts)} of ${names} ${UNREAD_PARTS_MISSING}`), ...(base.missing || [])];
  let percent = Math.min(base.percent,exclusiveCeiling) - deductions.reduce((sum, d) => sum + d.amount, 0);
  const exactClaims = grounding.every((g, i) => !/\[\d+\]/.test(sentences[i]) || g.exact);
  const claimFigures = new Set(figures(cleaned.body));
  const extraFigures = used.some(d => figures(sourceText(d)).some(value => !claimFigures.has(value)));
  if (rung === 1 && extraFigures && !passageDraft) add('The cited records contain other figures whose relationship to this claim has not been independently checked.', 'Verify each figure against its complete source clause.', 0);
  if (!exactClaims && !passageDraft) add('The draft paraphrases the source; exact clause equivalence has not been established.', 'An exact source-span check for each paraphrased claim.', 0);
  if (failures.length || partlyRead.length || gaps.length || degraded || !exactClaims || extraFigures || doubts.length ||
      others.length || partlyQuoted.length || passageDraft) percent = Math.min(percent, 89);
  if (gaps.some(g => g.reason_code === "unread_inputs")) percent = Math.min(percent, 69);
  if (gaps.some(g => /conflict/.test(g.type || ""))) percent = Math.min(percent, 69);
  if (rung === 3) percent = Math.min(percent, 69);
  // Better prose is presentation, not new evidence. Preserve the ceiling of
  // the previous attributed reading, even when a verifier supplies spans.
  if (boundGrounding && !groundedDraft) percent = Math.min(percent, exactDraft ? 89 : 69);
  if (prefixGrounding) percent = Math.min(percent, 69);
  if (rung === 4) percent = Math.min(percent, 30);
  // Title/question token overlap does not consume a heading's meaning. Only
  // neutral record labels may be omitted at High; scale, units and other
  // unchecked heading context need interpretation even after checker approval.
  // Preserve existing readings already below High rather than guessing how a
  // heading applies to their figures.
  if (rung === 1 && percent >= 90) for (const doc of used) {
    const unchecked = recordFeatures(doc).rows.filter(row => row.heading && !groundingContext.claims.has(row.exact) &&
      tokens(row.text).some(word => !PLAIN_TITLE_WORDS.has(stem(word))));
    for (const row of unchecked) {
      percent = Math.min(percent, 89);
      add(`The record "${recordTitle(doc)}" has an unconsumed heading "${quoteOf(row.text)}"; its scale, units or qualifications were not carried into the answer.`,
        `Check the complete heading "${quoteOf(row.text)}" against the cited figure before interpreting its scale, units or qualifications.`, 0);
    }
  }
  // Last numerical document post-condition: citation admission, model approval
  // and agreement cannot fill a missing provenance slot. This runs for every
  // document draft, including deterministic text, and only lowers certainty.
  if (unproved.length && !passageDraft) {
    const wasHigh = percent>=90;
    percent = Math.min(percent,89);
    // Source-bound clauses can lead without proving High. Keep every
    // provenance result, deduction and ceiling; unresolved source clocks
    // and exclusive facts still use quotations.
    if (rung===1 && !sourceBoundAnswer) {
      if (wasHigh) rung=2;
      answer=renderQuotes(used);
    }
  }
  if (!searchComplete) {
    percent = Math.min(percent, 10);
    add('The search did not complete.', 'A completed search over the requested sources and periods.');
  }
  if (boundGrounding) {
    // A model's span choices may narrow the displayed reading. That must not
    // erase deductions from an older partly read record or otherwise raise
    // the data score. Reuse the same pure boundary without span admission;
    // it performs no retrieval/model calls and cannot recurse into this arm.
    const prior = finalizeDocumentAnswer({ question, draft, docs, approvedDocs,
      checks, gaps, degraded, searchComplete, retrievedCount, screenedCount,
      coverage, requestedSource, deterministicDraft, verifiedPassageDraft, notice, asOf, salesDay });
    if (prior.confidence.percent < percent) {
      add('Written prose retains the lower assessment of the retrieved source reading.',
        prior.confidence.missing.join(' '), 0);
    }
    percent = Math.min(percent, prior.confidence.percent);
  }
  percent = Math.max(0, Math.min(percent, cleaned.ceiling));
  base.basis[0] = `${used.length} source record${used.length===1?'':'s'} read; ${rung===1 ? 'the draft passed citation checks' : 'the answer uses attributed record text without approving the original draft'}`;
  const basis = [...base.basis, ...deductions.map(d => d.reason), `Read ${used.length} of ${retrievedCount} retrieved records; the relevant corpus may contain additional records.`];
  const omitted = used.filter(d => d.read_coverage?.omitted_stored_chunks > 0);
  const partialReading = omitted.length
    ? `${sentenceStart(documentRecordReferences(omitted.map(d => d.n)))} ${omitted.length === 1 ? 'was' : 'were'} only partly read.`
    : '';
  const waiting = gaps.some(gap => gap.reason_code === "gmail_older_waiting" &&
    (requestedSource ? requestedSource === gap.source : used.some(doc => doc.source === gap.source) ||
      (!used.length && /\b(?:gmail|mail|emails?|inbox)\b/i.test(question))));
  // A check can fail after a recent load. Keep the cited mailbox's own state
  // in the missing evidence, without applying another score deduction.
  const brokenMail = (coverage?.sources || []).filter(source => source.kind === 'gmail' &&
    used.some(doc => doc.source === source.name) &&
    gaps.some(gap => gap.source === source.name && gap.type === 'sync_broken' && isConnectorGap(gap)));
  const labels = brokenMail.length && lateSourceLabels(coverage.sources);
  const mailGap = brokenMail.map(source => stateSentence(source.load_state ?? {
    id: 'try_failed', at: Number.isFinite(Date.parse(source.last_ingest_at)) ? source.last_ingest_at : null,
  }, labels.get(source), source.kind)).join(' ');
  const missingFrom = items => [...new Set([...(mailGap ? [mailGap] : []), ...(base.missing || []), ...items.map(d => d.missing),
    ...[partialReading].filter(Boolean), 'Independent verification and a complete search of the relevant source periods.'])];
  const missing = missingFrom(deductions);
  const sources = [...new Set(used.map(d => d.source))].map(source => source ?? '');
  const dates = [...new Set(used.map(dateLabel))];
  const smokeFacts = question === INSTALL_SMOKE_QUESTION ? smokeFooterFacts(used, retrievedCount, rung, gaps) : null;
  const confidence = { ...ownerConfidence({percent}), basis, reasons: basis,
    missing: smokeFacts?.missing ?? missing, deductions };
  const smokeReading = smokeFacts ? {
    claim: answer, ...smokeFacts,
    attributions: rung === 2 || rung === 3 ? used.map(d => documentAttribution(d, question, quoteLimit)) : [],
  } : null;
  const written = rung === 1 && !attributedAnswer;
  if (written && passageDraft && partialPassage) answer += '\n\nThe records cover this part of your question, and the remaining details are still open.';
  const fallbackReason = written || !used.length ? null
    : !cleaned.body || failures.some(c => c.unreadable || c.error) ? 'document_answer_unavailable'
    : failures.length ? 'document_check_failed'
    : unproved.length ? 'document_provenance_unproved'
    : others.length ? 'document_records_unreconciled'
    : 'document_source_binding_unproved';
  let reading;
  const requested = requestedTableRow(question, readable);
  if (!smokeFacts && attributedAnswer && used.length && (used.length > 1 || requested ||
      /\bamount\b/i.test(question) || used.some(doc => doc.retrieval_excerpts?.length))) {
    // All selection, reconciliation, provenance and confidence decisions are
    // finished. Move their complete reading, including contrary statements,
    // into coverage. A brief attributed lead cannot approve applicability or
    // silently discard an inconvenient record, row, qualifier or excerpt.
    reading = answer;
    answer = documentReadingLead(question, readable, used, requested, asOf, salesDay);
  }
  // Installation reconnects verify the canonical smoke footer from structured
  // evidence. The same coverage limits are already represented in smokeFacts.
  const connectorNote = smokeFacts || mail?.footer ? null : rung === 4 ? unreadConnectorNote
    : connectorCoverageNote(gaps, used, question, requestedSource, coverage);
  // The order of arrival is a property of the authorized mailbox list. Its
  // own words lead, and the attributed reading's score ceiling stays.
  if (mail) {
    answer = mail.footer ? mail.lead : `${mail.lead}\n${answer}`;
    if (mail.footer) reading = undefined;
  }
  // Google said whose file it is. That is a fact about the record, beside the
  // reading: it approves no draft and moves no confidence.
  const ownerNote = smokeFacts ? null : fileOwnerNote(question, used);
  if (ownerNote) answer = `${ownerNote}\n\n${answer}`;
  if (waiting && !smokeFacts) answer += "\nSome older mail is still waiting to be read.";
  if (connectorNote) answer += `\n\n${connectorNote}`;
  const ownerMissing = missingFrom(deductions.filter(deduction => !deduction.connector));
  const details = /\b(?:full|all|detailed|show|list) (?:the )?(?:gap details|gaps|missing evidence|coverage details|reading details|details)\b/i.test(question);
  const summary = !smokeFacts && !details && !mail?.footer ? documentGapSummary(ownerMissing, gaps, used, mailGap) : null;
  const mailFooter = mailGap && !smokeFacts
    ? mail?.footer?.replace('\nMissing or counted twice: ', part => part + mailGap + ' ') : mail?.footer;
  answer += mailFooter ?? documentAnswerFooter({ read: used.length, retrieved: retrievedCount, sources, dates,
    missing: ownerMissing, ...smokeFacts, rung, reading, summary });
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('DOCUMENT_ANSWER_EMPTY');
  return { answer, confidence, confidence_text: ownerConfidenceLine(confidence),
    documents_set_aside: screenedCount || undefined,
    fallback_reason: documentFallbackReason({ rung, written, connectorNote, gaps, degraded, searchComplete, screenedCount, failures, cleaned }),
    source_coverage_note: connectorNote || undefined,
    ...(ownerNote ? { file_owner_note: ownerNote } : {}),
    answer_contract: {version:1, kind:'document', rung, read_count:used.length, retrieved_count:retrievedCount,
      ...(summary || mail?.footer ? { gap_summary: true } : {}),
      ...(mail ? { saved_mail: true } : {}),
      ...(written ? { written: true } : {}),
      ...(written && passageDraft ? { passage_checked: true } : {}),
      ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
      ...(reading ? { reading_in_coverage: true } : {}),
      ...(smokeReading ? { smoke_reading: smokeReading } : {}),
      read_coverage:used.filter(d=>d.read_coverage).map(d=>({n:d.n,...d.read_coverage,
        prepared_chars:sourceText(d).length,answer_clauses_checked:rung===1&&!passageDraft?'complete':'partial'})),
      ...(provenance.required ? {provenance:{version:1,complete:provenance.complete,
        checked_records:provenance.checked_records,checks:provenance.checks.map(({check,proven})=>({check,proven}))}} : {})}, usedDocs:used };
}

// Old Workers can attach confidence in rejecting a draft. Rebuild the owner
// reading from returned evidence so a stale label cannot approve that draft.
export function legacyDocumentResponse(body) {
  const completed = body.answer_contract && typeof body.answer === 'string' && body.answer.trim();
  if (completed || body.ledger || !(['coverage_incomplete', 'answer_withheld', 'search_unavailable'].includes(body.status) || body.degraded)) return body;
  const rows = body.results || [];
  const scoringGaps = (body.gaps || []).map(gap => ({ ...gap,
    ...(typeof gap.detail === 'string' ? { detail: gap.detail.replace(/\s*Want[^?]*\?/g, '') } : {}) }));
  // A legacy veto is an incomplete check, not owner-facing refusal copy.
  // Keep that gap in scoring while rebuilding the reading from returned text.
  const legacyVeto = body.status === 'answer_withheld' || /\bwithheld\b/i.test(body.notice || '');
  const notice = legacyVeto
    ? 'The evidence check is incomplete. This reading is provisional.'
    : (body.notice || 'Source coverage is incomplete. This result is provisional.');
  if (legacyVeto) scoringGaps.push({ type: 'legacy_evidence_incomplete',
    detail: 'The evidence check did not verify the answer.',
    missing: 'Readable source records and a completed evidence check for this question.' });
  const reading = finalizeDocumentAnswer({ draft: body.answer, docs: rows, gaps: scoringGaps,
    checks: body.evidence_gate ? [body.evidence_gate] : [], degraded: body.degraded,
    searchComplete: body.status !== 'search_unavailable' && !body.degraded && rows.some(row => sourceText(row)),
    notice: notice
      .replaceAll((body.gaps || []).some(gap => ['ledger_not_consulted', 'ledger_out_of_coverage'].includes(gap.type)) ? 'Source coverage' : /$^/g, 'The connected records') });
  // Candidate relevance cannot imply a verified answer to a categorical draft.
  if ((!body.answer || documentAnswerHasRefusal(body.answer)) && reading.confidence.percent > 30) {
    reading.confidence = { ...reading.confidence, ...ownerConfidence({ ...reading.confidence, percent: 30 }) };
  }
  if (Number.isFinite(body.confidence?.percent) && body.confidence.percent < reading.confidence.percent)
    reading.confidence = { ...reading.confidence, ...ownerConfidence({ ...reading.confidence, percent: body.confidence.percent }) };
  reading.confidence.missing = [...new Set([...(body.confidence?.missing || []), ...reading.confidence.missing])];
  reading.confidence_text = ownerConfidenceLine(reading.confidence);
  return { ...body, ...reading, notice, status: undefined };
}
