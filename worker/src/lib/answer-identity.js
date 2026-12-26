import { finalizeDocumentAnswer } from './document-answer-reading.js';

// Labels nominate subjects, never authorize access or establish that two
// different stored keys are the same person. Call only after access and the
// sensitive-record screen. No source prose or model output supplies identity.
const words = value => String(value || '').normalize('NFKC').toLowerCase()
  .replace(/['’]s\b/g, '').match(/[\p{L}\p{N}]+/gu) || [];
const key = value => words(value).join(' ');
const generic = new Set(('the my our owner personal business company account accounts checking savings card loan ' +
  'invoice amount payment report document records source client customer person people household bank trust property investment ' +
  'current latest what which when where who how ' +
  'a an of for in on at to from with by as and or is are was were has have had do does did can could ' +
  'would should may will please show tell find list give both each all it its we i me us your').split(' '));
const label = value => typeof value === 'string' && value.length <= 160
  ? value.replace(/[\r\n?]/g, ' ').replace(/\s+/g, ' ').trim() : '';
const contains = (haystack, needle) => needle && ` ${haystack} `.includes(` ${needle} `);
const genericAccountWords = new Set(('the my our personal business company household bank checking savings credit card loan ' +
  'account accounts acct accts biz corporate shop shops own').split(' '));
const genericSelector = value => {
  const tokens = words(value);
  return tokens.length > 0 && tokens.every(token => genericAccountWords.has(token));
};

export function documentIdentityDecision(rows, question) {
  // A person on a call is not a client label, and most calls carry none. Only
  // a call that was found by its start time has a local_time.
  if (rows.some(row => row.local_time)) return null;
  const questionKey = key(question);
  const identities = new Map();
  for (const row of rows) {
    const name = label(row.client);
    if (!name) continue;
    // A slug is an exact stored key. Normalizing a display name must never
    // normalize a key on just one side of the membership decision.
    // entity_slug can identify the owning firm while client names identify
    // its different customers. Sharing an owner never makes them aliases.
    const id = JSON.stringify([row.entity_slug || null,key(name)]);
    if (!identities.has(id)) identities.set(id, {id, names:new Set(), rows:[]});
    identities.get(id).names.add(name);
    identities.get(id).rows.push(row);
  }
  // Resolve each mention locally. A complete name can resolve its own
  // shorter prefix, but cannot consume a different short name elsewhere in
  // the question. Group identical spans before discarding contained prefixes.
  const spans = new Map();
  for (const identity of identities.values()) for (const name of identity.names) {
    const tokens = words(name);
    for (let n = 1; n <= tokens.length; n++) {
      if (tokens.slice(0,n).every(token => generic.has(token))) continue;
      const wanted = tokens.slice(0,n).join(' ');
      for (let at = questionKey.indexOf(wanted); at >= 0; at = questionKey.indexOf(wanted,at+1)) {
        const end = at+wanted.length;
        if ((at && questionKey[at-1] !== ' ') || (end < questionKey.length && questionKey[end] !== ' ')) continue;
        const spanKey = `${at}:${end}`;
        if (!spans.has(spanKey)) spans.set(spanKey,{start:at,end,ids:new Set()});
        spans.get(spanKey).ids.add(identity.id);
      }
    }
  }
  const mentions = [];
  let through = -1;
  for (const span of [...spans.values()].sort((a,b) => a.start-b.start || b.end-a.end)) {
    if (span.end <= through) continue;
    const previous = mentions.at(-1);
    if (previous && span.start < previous.end) {
      previous.end = span.end;
      for (const id of span.ids) previous.ids.add(id);
    } else mentions.push(span);
    through = span.end;
  }
  if (!mentions.length) return null;
  const unresolved = mentions.find(mention => mention.ids.size > 1);
  const selected = [...(unresolved ? unresolved.ids : new Set(mentions.flatMap(mention => [...mention.ids])))]
    .map(id => identities.get(id));
  if (unresolved) return {state:'ambiguous',kind:'subject',examined_count:rows.length,
    choices:selected.map(match => {
      const name = [...match.names][0];
      const duplicate = selected.some(other => other !== match && [...other.names].some(value => key(value) === key(name)));
      return duplicate ? `${name} (${match.rows[0].entity_slug})` : name;
    })};
  // Ordinary mail and files carry no client label. That is not another
  // subject: a newer message naming the same person must stay beside the
  // labelled record, or an old address is stated with nothing against it. It
  // counts by the stored name or by the words the question used for it.
  const names = [...selected.flatMap(match => [...match.names].map(key)),
    ...mentions.map(mention => questionKey.slice(mention.start,mention.end))];
  const unlabeledMention = row => !label(row.client) &&
    [row.title,row.snippet].some(text => names.some(name => contains(key(text),name)));
  return {state:'resolved',kind:'subject',
    subject:selected.map(match => [...match.names].sort((a,b) => b.length-a.length)[0]).join(' and '),
    examined_count:rows.length,rows:rows.filter(row => selected.some(match => match.rows.includes(row)) || unlabeledMention(row))};
}

export function accountIdentityDecision(accounts, intent) {
  // The balance reader already lists separate candidates and marks the
  // selection ambiguous; it does not authorize a combined named-account sum.
  if (intent.kind === 'balance' || accounts.length < 2 || intent.scopePlan) return null;
  const selector = intent.operationScope?.refinement || intent.accountSelector || intent.modelAccountScope;
  const selectorMask = /^(?:\d{1,4})$/.test(key(selector)) ? key(selector)
    : /\b(?:ending(?: in)?|account|acct) (\d{1,4})$/.exec(key(selector))?.[1];
  const mask = intent.mask || selectorMask;
  // The ownership reader already resolved the role. A type word alone can
  // describe that group even if one of its accounts has the same short label.
  if (!mask && !intent.accountSelector && intent.ownershipScope?.residual === '' &&
      key(selector) === key(intent.ownershipScope.selector)) return null;
  if (!mask && (intent.operationScope?.type === 'entity' || intent.operationScope?.role &&
      (!intent.operationScope.refinement || generic.has(key(selector))))) return null;
  if (!mask && (!selector || generic.has(key(selector)))) return null;
  if (!mask && intent.accountScopeUnresolved) return null;
  // Compound ownership/type words use the reader's resolved denominator only
  // when no literal nickname was bound. Exact recorded names still win, even
  // when all their words are generic; their distinct identities cannot be added.
  const resolvedDenominator = Boolean((intent.ownershipScope && !intent.ownershipScope.residual) ||
    intent.accountKind || intent.operationScope?.role);
  if (!mask && resolvedDenominator && !intent.accountSelector && genericSelector(selector) &&
      !accounts.some(account => account.members.some(member => key(member.label) === key(selector)))) return null;
  const withoutKind = value => key(value).replace(/\b(?:account|acct|credit|card|checking|savings|loan|investment|retirement|escrow)\b/g,'').replace(/\s+/g,' ').trim();
  if (!mask && !accounts.some(account => account.members.some(member =>
    key(member.label) === key(selector) || withoutKind(selector) && contains(key(member.label),withoutKind(selector))))) return null;
  // A confirmed entity can legitimately own several accounts. A singular
  // account nickname or ending cannot authorize their combined figure.
  if (!mask && accounts.every(account => account.members.every(member => key(member.entity_label) === key(selector))) &&
      new Set(accounts.map(account => account.entity_slug)).size === 1) return null;
  return {state:'ambiguous',kind:'account',examined_count:accounts.length,
    choices:accounts.map(account => {
      const member = account.members[0];
      return [label(member.label) || 'account', member.mask ? `ending ${member.mask}` : null,
        label(member.entity_label), `record ${account.account_slug}`].filter(Boolean).join(', ');
    })};
}

export function ledgerLiteralIdentityDecision(inventory, literal) {
  if (typeof literal !== 'string' || generic.has(key(literal))) return null;
  const subjects = documentIdentityDecision(inventory.flatMap(account => account.members.map(member =>
    ({client:member.entity_label,entity_slug:member.entity_slug}))), literal);
  if (subjects?.state === 'ambiguous') return subjects;
  const matches = inventory.filter(account => account.members.every(member =>
    key(member.label) === key(literal) || /^\d{1,4}$/.test(literal) && member.mask === literal));
  return accountIdentityDecision(matches, {accountSelector:literal});
}

// The modern MCP money handoff has no extracted ledger intent. Resolve only
// literal nominations against its already-authorized inventory, never dates,
// postings, amounts or a model's interpretation of the owner's question.
export function moneyQuestionIdentityDecision(inventory, question) {
  const masks = [...new Set([...key(question).matchAll(/\b(?:accounts?|accts?|cards?)(?: ending(?: in)?)? (\d{1,4})\b|\bending(?: in)? (\d{1,4})\b/g)]
    .map(match => match[1] || match[2]))];
  // A payee slot is not a bank-account nomination merely because an owned
  // account has the same label. Explicit account/ending context stays eligible.
  if (!masks.length && !/\b(?:accounts?|accts?|balances?|ending)\b/.test(key(question)) &&
      /\b(?:spend|spent|spending|charges?|purchases?|expenses?) at\b|\b(?:pay|paid|payments?) to\b|\b(?:deposits?|receipts?|received) from\b/.test(key(question))) return null;
  let pool = inventory;
  const named = (accounts, entity = false) => documentIdentityDecision(accounts.flatMap(account =>
    account.members.map(member => ({client:entity ? member.entity_label : member.label,
      entity_slug:entity ? member.entity_slug : account.account_slug,account}))), question);
  // Bind an already resolved literal before considering other context. A
  // conflicting ending cannot make a shorter alias of another account win.
  const originalNames = named(inventory), originalEntities = named(inventory,true);
  const binding = originalNames?.state === 'resolved' ? originalNames
    : !originalNames && originalEntities?.state === 'resolved' ? originalEntities : null;
  if (binding) pool = inventory.filter(account => binding.rows.some(row => row.account === account));
  if (masks.length === 1 && binding) {
    const matches = inventory.filter(account => account.members.every(member => member.mask === masks[0]));
    if (matches.length && !pool.some(account => matches.includes(account))) {
      return accountIdentityDecision([...new Set([...pool,...matches])],{mask:masks[0]});
    }
  }
  if (originalNames?.state === 'ambiguous' && /\b(?:and|between|compare|versus|vs)\b/.test(key(question)))
    return {...originalNames,kind:'account'};
  // A full nickname, entity or ending may disambiguate another nomination.
  // Every step intersects the same authorized set; none can widen it.
  for (let pass = 0; pass < 2; pass++) {
    if (masks.length === 1 && (!binding || pool.length === 1)) {
      const matches = pool.filter(account => account.members.every(member => member.mask === masks[0]));
      if (matches.length) pool = matches;
    }
    for (const entity of [false,true]) {
      const decision = named(pool,entity);
      if (decision?.state === 'resolved') pool = pool.filter(account => decision.rows.some(row => row.account === account));
    }
  }
  const accounts = named(pool), entities = named(pool,true);
  if (accounts?.state === 'ambiguous') return {...accounts,kind:'account'};
  if (entities?.state === 'ambiguous') return entities;
  for (const mask of masks) {
    const matches = pool.filter(account => account.members.every(member => member.mask === mask));
    const decision = accountIdentityDecision(matches,{mask});
    if (decision) return decision;
  }
  const resolved = accounts?.state === 'resolved' ? accounts : entities?.state === 'resolved' ? entities : null;
  return resolved ? {state:'resolved',kind:'subject',subject:resolved.subject} : null;
}

export function identityClarificationAnswer(decision) {
  const choices = [...new Set(decision.choices)];
  const question = decision.kind === 'account'
    ? 'Which account do you mean? Please give its full nickname or bank and ending digits.'
    : `Which one do you mean: ${choices.slice(0,3).join(' or ')}${choices.length > 3 ? ' (or another match)' : ''}?`;
  const gap = {type:'identity_ambiguous',detail:'The named subject matches more than one stored identity.',
    missing:'Your choice of the exact person, company or account; amounts for these identities have not been combined.'};
  const finalized = finalizeDocumentAnswer({docs:[],gaps:[gap],notice:question,
    retrievedCount:decision.examined_count,searchComplete:false});
  return {mode:'think',...finalized,usedDocs:undefined,identity_resolution:decision,
    answer_contract:{...finalized.answer_contract,kind:'identity_clarification'},
    answer:question + '\n\n' + finalized.answer.slice(finalized.answer.indexOf('Coverage:')),
    results:[],citations:[],gaps:[gap],
    evidence_gate:{supported:false,complete:false,evidence:[],reason:gap.detail}};
}
