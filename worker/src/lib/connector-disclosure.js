import { immutableConnectorBoundary } from './connector-read-boundary.js';

export const DEFAULT_CONNECTOR_DISCLOSURE = Object.freeze({maxChars:32768,pageChars:2000});
const invalid = () => Object.assign(new Error('The connection excerpt permission needs owner review.'),{code:'CONNECTOR_BOUNDARY_INVALID'});

export async function connectorDisclosure(env, grant, {now=Date.now,onDecision=()=>{}} = {}) {
  onDecision({kind:'consent'});
  const scope=immutableConnectorBoundary(grant.dataBoundary);
  const policy=grant.disclosurePolicy ?? DEFAULT_CONNECTOR_DISCLOSURE;
  if (!policy || Object.keys(policy).sort().join(',')!=='maxChars,pageChars' ||
    !Number.isSafeInteger(policy.maxChars) || policy.maxChars<1 || policy.maxChars>1000000 ||
    !Number.isSafeInteger(policy.pageChars) || policy.pageChars<1 || policy.pageChars>60000 ||
    typeof grant.grantId!=='string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(grant.grantId) ||
    !Number.isSafeInteger(grant.epoch) || grant.epoch<1) throw invalid();
  const bytes=new TextEncoder().encode(JSON.stringify({scope,disclosurePolicy:{maxChars:policy.maxChars,pageChars:policy.pageChars}}));
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
  const {grantId,epoch}=grant, {maxChars,pageChars}=policy;
  const existing=await env.DB.prepare('SELECT boundary_digest,max_chars FROM connector_disclosure_usage WHERE grant_id=?1 AND epoch=?2').bind(grantId,epoch).first();
  if(existing && (existing.boundary_digest!==digest || existing.max_chars!==maxChars))throw invalid();
  // Freshness gates activation. A retained, matching epoch receipt is already
  // activated; token/grant expiry and revocation remain the issuer's boundary.
  if (!existing && (policy.maxChars>DEFAULT_CONNECTOR_DISCLOSURE.maxChars || policy.pageChars>DEFAULT_CONNECTOR_DISCLOSURE.pageChars)) {
    const consent=grant.bulkConsent, instant=now();
    if (!consent || consent.grantId!==grant.grantId || consent.epoch!==grant.epoch || consent.boundaryDigest!==digest ||
      consent.userVerified!==true || !Number.isSafeInteger(consent.verifiedAt) || !Number.isSafeInteger(consent.expiresAt) ||
      consent.verifiedAt>instant || consent.verifiedAt<instant-300000 || consent.expiresAt<=instant) throw invalid();
  }
  await env.DB.prepare(`INSERT INTO connector_disclosure_usage(grant_id,epoch,boundary_digest,max_chars,used_chars)
    VALUES (?1,?2,?3,?4,0) ON CONFLICT(grant_id,epoch) DO NOTHING`).bind(grantId,epoch,digest,maxChars).run();
  // A changed limit or scope cannot reset a live epoch. Concurrent updates use
  // one guarded database transition; no request-local/global counter grants IO.
  const row=await env.DB.prepare('SELECT boundary_digest,max_chars FROM connector_disclosure_usage WHERE grant_id=?1 AND epoch=?2').bind(grantId,epoch).first();
  if (row?.boundary_digest!==digest || row?.max_chars!==maxChars) throw invalid();
  return Object.freeze({pageChars,async reserve(chars) {
    if (!Number.isSafeInteger(chars) || chars<0) throw invalid();
    const receipt=await env.DB.prepare(`UPDATE connector_disclosure_usage SET used_chars=used_chars+?1
      WHERE grant_id=?2 AND epoch=?3 AND boundary_digest=?4 AND max_chars=?5 AND used_chars<=max_chars-?1
      RETURNING used_chars`).bind(chars,grantId,epoch,digest,maxChars).first();
    onDecision({kind:'disclosure',permitted:!!receipt});
    return !!receipt;
  }});
}

export function connectorAllowanceAnswer() {
  return {content:[{type:'text',text:JSON.stringify({status:'partial',
    answer:'The approved excerpt allowance for this connection has been used. The requested additional record detail is unknown here. The money overview still provides the approved aggregate figures.' +
      '\n\nCoverage: This answer covers only the excerpts already delivered under this connection permission.' +
      '\nMissing or counted twice: Additional record text requires a matching fresh owner approval in the Brain app. Its monetary impact is unknown.' +
      '\nEstimates: No additional amount has been estimated.' +
      '\nHow to check: Use the money overview for the available aggregate figures, or approve the exact additional reading in the Brain app.',
    coverage_text:'This answer covers only the excerpts already delivered under this connection permission.',
    missing:'Additional record text requires a matching fresh owner approval in the Brain app. Its monetary impact is unknown.',
    estimate:'No additional amount has been estimated.',
    next_step:'Use the money overview for the available aggregate figures, or approve the exact additional reading in the Brain app.',
    page:{complete:false,next_offset:null},
    confidence:{percent:0,level:'Low',reasons:['The approved cumulative excerpt allowance has been used.'],missing:['Fresh owner approval for the exact additional reading.']},
  })}]};
}
