import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createProductFixture } from './product-contract-fixture.mjs';
import { makeCredential, signAssertion } from './webauthn-fixtures.mjs';

export const ORIGIN = 'https://brain.invalid';
export const RESOURCE = ORIGIN + '/mcp';
export const CALLBACK = 'https://assistant.invalid/callback';
export const CURRENT = '2026-07-28';
export const NOW = Date.parse('2026-11-29T12:00:00Z');
export const TOOLS = ['ask', 'search', 'fetch', 'brain_money_overview', 'brain_money_guide', 'brain_money_query', 'send_help_note', 'conversations'];
const hash = value => createHash('sha256').update(value).digest('hex');

export async function connectorFixture(t) {
  t.mock.method(Date, 'now', () => NOW);
  let network = 0;
  t.mock.method(globalThis, 'fetch', async () => { network++; throw new Error('offline transport prohibited'); });
  const f = await createProductFixture({ env: { BRAIN_CONNECTOR_CONSENT_PILOT: '1', MCP_DUAL_ERA_PILOT: '1' } });
  t.after(() => { f.close(); assert.equal(network, 0, 'no ambient transport attempted'); });
  let clock = NOW;
  f.env.OAUTH_CLOCK = { now: () => clock };
  f.advance = duration => { clock += duration; };
  const credential = await makeCredential({ rpId: 'brain.invalid' });
  const jwk = await crypto.subtle.exportKey('jwk', credential.pair.publicKey);
  f.raw(`INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,nickname,created_at)
    VALUES (?,?,-7,0,'Owner device',?)`, credential.credentialId, JSON.stringify(jwk), NOW);
  f.owner = () => f.ownerHeaders({ credentialId: credential.credentialId });
  const stamp = new Date(NOW).toISOString();
  f.raw("INSERT INTO sources(name,kind,created_at) VALUES ('fixture','upload',?)", stamp);
  f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,content_hash,document_date,date_reliable,text_source,text_reliable,ingested_at)
    VALUES ('fixture:record','fixture','record','Approved record',?,?,1,'native',1,?)`, hash('Approved quantity is 42.'), NOW, NOW);
  f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,source,chunk_ix,text)
    VALUES ('fixture:record:0','fixture:record','fixture',0,'Approved quantity is 42.')`);
  f.raw(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at)
    VALUES ('owner-business','Owner business','business','owner_stated','confirmed',?)`, stamp);
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,mask,feed_mode,provenance,basis_state,recorded_at)
    VALUES ('operating','owner-business','Operating','checking','asset','1111','manual','owner_stated','confirmed',?)`, stamp);
  for (const [id, amount] of [['first', 10050], ['second', 2500]]) {
    f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,provenance,basis_state,recorded_at)
      VALUES (?,'operating','2026-11-20',?,'inflow','USD','owner_stated','confirmed',?)`, id, amount, stamp);
  }
  let policyDecisions = 0;
  const metadataId = 'https://assistant.invalid/oauth/client.json';
  f.env.OAUTH_CLIENT_METADATA = {
    cache: new Map(),
    decision() { policyDecisions++; },
    async resolve() { return ['93.184.216.34']; },
    async fetch() {
      return { response: new Response(JSON.stringify({ client_id: metadataId, client_name: 'Reader',
        redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }), { headers: { 'Content-Type': 'application/json' } }),
      peerAddress: '93.184.216.34' };
    },
  };
  f.register = async path => {
    if (path === 'metadata') return metadataId;
    if (path === 'pre-registered') {
      const id = crypto.randomUUID();
      f.raw('INSERT INTO oauth_clients(client_id,client_name,redirect_uris,created_at) VALUES (?,?,?,?)',
        id, 'Reader', JSON.stringify([CALLBACK]), clock);
      return id;
    }
    const response = await f.post('/oauth/register', { client_name: 'Reader', redirect_uris: [CALLBACK] });
    assert.equal(response.status, 201);
    return (await response.json()).client_id;
  };
  f.pending = async client => {
    const verifier = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
    const q = new URLSearchParams({ client_id: client, redirect_uri: CALLBACK, response_type: 'code',
      resource: RESOURCE, scope: 'librarian offline_access', state: 'fixture-state',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    const page = await f.worker.fetch(new Request(ORIGIN + '/oauth/authorize?' + q), f.env, {});
    assert.equal(page.status, 200);
    const literal = (await page.text()).match(/const q = ("(?:[^"\\]|\\.)*");/);
    assert.ok(literal, 'real authorize page reached');
    const params = new URLSearchParams(JSON.parse(literal[1]));
    const endpoint = '/oauth/authorize/decision?' + params;
    const before = f.seen.sql.length;
    const warm = await f.post(endpoint, {}, await f.owner());
    assert.equal(warm.status, 403, 'warm cookie alone cannot authorize');
    assert.ok(f.seen.sql.slice(before).some(sql => /FROM connector_consent_intents/.test(sql)), 'consent decision reached');
    const options = await f.post(endpoint, { action: 'options' }, await f.owner());
    assert.equal(options.status, 200);
    const assertion = { credentialId: credential.credentialId, ...await signAssertion({
      pair: credential.pair, rpId: 'brain.invalid', origin: ORIGIN, challenge: (await options.json()).challenge,
      counter: f.first('SELECT sign_count FROM owner_passkeys').sign_count + 1, uv: true }) };
    const approved = await f.post(endpoint, { assertion }, await f.owner());
    assert.equal(approved.status, 200, 'fresh matching consent succeeds');
    const redirect = new URL((await approved.json()).redirect);
    assert.equal(redirect.searchParams.get('iss'), ORIGIN);
    return { grant_type: 'authorization_code', client_id: client, redirect_uri: CALLBACK,
      code: redirect.searchParams.get('code'), code_verifier: verifier, resource: RESOURCE };
  };
  f.exchange = async payload => {
    const response = await f.post('/oauth/token', payload);
    assert.equal(response.status, 200, 'valid code or refresh exchange');
    return response.json();
  };
  f.connect = async client => f.exchange(await f.pending(client));
  f.renew = (client, refresh) => f.exchange({ grant_type: 'refresh_token', client_id: client, refresh_token: refresh, resource: RESOURCE });
  f.rpc = async (access, method, params = {}, { version = CURRENT, id = crypto.randomUUID(), key } = {}) => {
    const modern = version === CURRENT;
    const body = { jsonrpc: '2.0', id, method, params: modern ? { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {},
    } } : params };
    const headers = { Authorization: 'Bearer ' + access, 'MCP-Protocol-Version': version };
    if (modern) { headers['Mcp-Method'] = method; if (params.name) headers['Mcp-Name'] = params.name; }
    if (key) headers['Idempotency-Key'] = key;
    const response = await f.post('/mcp', body, headers);
    return { status: response.status, body: await response.json() };
  };
  f.call = (access, name, args = {}, options) => f.rpc(access, 'tools/call', { name, arguments: args }, options);
  f.countReads = start => f.seen.sql.slice(start).filter(sql => /\b(?:FROM|JOIN)\s+(?:documents|chunks|fin_transactions)\b/i.test(sql)).length;
  f.policyDecisions = () => policyDecisions;
  return f;
}
