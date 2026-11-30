import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { promptForCloudflareOAuthAccount, runNumberedKitOperation as productOperation } from '../../../../../product-cli/brain.mjs';
import { withCloudflareOAuthSession } from '../../../../../product-cli/operations/cloudflare-oauth-session.mjs';
import { runSetupWrangler } from '../../../../../product-cli/operations/installer-cloudflare-return.mjs';
import { installerDigest } from '../../../../../product-cli/operations/installer-session.mjs';
export { createNumberedInstallerSession } from '../../../../../product-cli/operations/installer-session.mjs';

if (process.env.FIXTURE_STAGE_TWO !== '1' || process.env.BRAIN_NO_WRANGLER_LOGIN !== '1') throw Error('FIXTURE_ONLY');
globalThis.fetch = async () => { throw Error('FIXTURE_NETWORK_FORBIDDEN'); };
const accountId = 'a'.repeat(32);
const hostname = 'brain.example.invalid';
const attempt = 'A'.repeat(24);
const expiresAt = Date.now() + 120_000;
const period = {from:'2026-11-01', through:'2026-11-28'};
const id = () => randomBytes(16).toString('hex');
const approve = async (session, key, context, revision) => {
  const reply = await session.askSetup(key, context, {revision, digest:installerDigest(context)});
  assert.deepEqual(reply, {action:'approve', value:true});
};

async function browser(session, provider, url, prove) {
  const operation = await session.openProvider({operation:id(), provider, mode:'browser', binding:installerDigest(provider)});
  assert.equal((await operation.navigate(url)).opened, true);
  await prove();
  assert.equal((await operation.finish('verified', 'provider_verified')).result, 'verified');
}

export async function runNumberedKitSetup({manifest, session, kit}) {
  const revision = kit.choices.revision;
  const binding = {revision, digest:kit.choicesDigest};
  const owner = {id:accountId, name:'Owner account'};
  const other = {id:'b'.repeat(32), name:'Other account'};
  let authAttempt;
  let signIns = 0;
  let lists = 0;
  const result = await withCloudflareOAuthSession({
    installIdentity:'fixture-setup-install', reauthorize:true, approvalMode:'callback',
    installerSession:session, installerBinding:binding, workersSubdomainRequired:false,
    workingDirectory:dirname(manifest),
    processRunner(command, args, settings) {
      assert.equal(command, 'npx');
      assert.ok(args.some(arg => arg.includes('wrangler@')));
      if (args.includes('keyring')) return {status:0};
      if (args.includes('create')) {
        assert.ok(args.includes('--browser') && args.some(arg => arg.includes('8976')));
        const program = [
          'setInterval(() => {}, 1000)',
          'process.stderr.write("The OAuth callback server could not bind to localhost:8976 because the port is already in use."); process.exitCode = 1',
          'process.stderr.write("Timed out waiting for authorization code, please try again."); process.exitCode = 1',
          'process.exit(0)',
          'process.exit(0)',
        ][signIns++];
        assert.ok(program);
        return runSetupWrangler('fake-wrangler', args, {timeout:5000}, {
          signal:settings.signal,
          spawnProcess: (_command, _args, options) => spawn(process.execPath, ['-e', program], options),
        });
      }
      assert.ok(args.includes('token'));
      return {status:0, stdout:Buffer.from(JSON.stringify({type:'oauth', token:'fixture-value-only'}))};
    },
    async fetchImpl(url, request) {
      assert.equal(url.origin, 'https://api.cloudflare.com');
      assert.equal(request.method, 'GET');
      if (url.pathname === '/client/v4/accounts') {
        const result = ++lists === 1 ? [other, owner] : [owner];
        return Response.json({success:true, errors:[], result, result_info:{page:1, count:result.length, total_count:result.length, total_pages:1}});
      }
      assert.ok(url.pathname.startsWith('/client/v4/accounts/' + owner.id));
      return Response.json({success:true, errors:[], result:url.pathname.endsWith(owner.id) ? owner : []});
    },
    prompt(request) {
      authAttempt = id();
      return promptForCloudflareOAuthAccount(request, {installerSession:session, installerBinding:binding, authAttempt});
    },
    async beforeProductPreflight(account) {
      const paid = {accountId:account.id, label:account.name, authAttempt, costRevision:kit.costRevision};
      assert.deepEqual(await session.askSetup('cloudflare.paid', paid, {revision,digest:installerDigest(paid)}),
        {action:'paid', value:true});
    },
  });
  assert.equal(signIns, 5);
  assert.equal(lists, 2);
  assert.equal(result.account.id, owner.id);
  await approve(session, 'creation.approve', {accountId, choicesDigest:kit.choicesDigest, scopeDigest:kit.scopeDigest}, revision);
  writeFileSync(join(dirname(manifest),'CREATE-STARTED.json'), JSON.stringify({
    schema:2, build:kit.control.build, arguments:kit.arguments, choices:kit.choices, choicesDigest:kit.choicesDigest,
    folderIdentity:kit.folderIdentity, identity:{accountId, manifestIdentity:null},
  }), {flag:'wx'});
  writeFileSync(manifest, JSON.stringify({
    brain:{domain:hostname, worker_name:'fixture-worker'}, client:{slug:kit.choices.slug},
    infrastructure:{cloudflare:{account_id:accountId, d1_database_id:'fixture-database'}},
  }), {flag:'wx'});
}

function fakePasskey(url, request) {
  const address = new URL(url);
  assert.equal(address.hostname, hostname);
  assert.equal(request.redirect, 'error');
  if (request.method === 'POST') {
    assert.deepEqual(JSON.parse(request.body), {hostname,account:accountId});
    return Response.json({attempt, rpId:hostname, expiresAt,
      url:'https://' + hostname + '/installer/passkey#attempt=' + attempt + '&enroll=installer_' + 'R'.repeat(32)});
  }
  assert.equal(address.pathname.split('/').at(-2), attempt);
  assert.equal(request.headers['X-Installer-Account'], accountId);
  return Response.json({attempt,rpId:hostname,enrollment:'verified',testSignIn:'verified',expiresAt});
}

function fixtureJourney({input, manifestIdentity, brainIdentity}) {
  const sourceId = input.selectedFolder ? 'folder' : 'drive';
  const scope = {selection:'fixture-selection', ...period};
  const same = {manifestIdentity, brainIdentity};
  const itemId = 'fixture-item';
  const question = 'What is the recorded total for November 1 through November 28?';
  const citation = {sourceId,itemId,locator:'fixture-record',usable:true};
  const sourceReceipt = id();
  let stored = false;
  return {
    sources:[{sourceId,selected:true,scope}],
    connectionReceipt:{verified:true, ...same},
    product: {
      async previewSource(request) {
        assert.deepEqual(request.scope, scope);
        return {sourceId, scope, previewRevision:1, count:1, costRevision:input.costRevision, ...period};
      },
      async loadApprovedSource(request) {
        assert.equal(request.operation,'source.load.first-batch');
        assert.equal(request.backgroundAllowed,false);
        assert.equal(stored,false);
        stored=true;
      },
      async readSourceEvidence(request) {
        assert.ok(stored);
        return {...same, sourceId, scopeDigest:request.scopeDigest, previewRevision:1, receiptId:sourceReceipt,
          accepted:1, stored:1, queryVisible:1, remaining:0, coverage:period,
          items:[{itemId, accepted:true, stored:true, queryVisible:true, question, citation,
            truth:{independent:true,figureMinor:12345,period,coverage:{accountLast4:[],...period},
              dataConfidence:{computed:true, evidenceId:'fixture-score', percent:100}}}]};
      },
      async previewConnection() { throw Error('FIXTURE_DUPLICATE_CONNECTION'); },
      async applyApprovedConnection() { throw Error('FIXTURE_DUPLICATE_CONNECTION'); },
      async queryAnswer(request) {
        assert.equal(request.itemId,itemId);
        assert.equal(request.question,question);
        return {receiptId:id(), sourceReceipt, sourceId,itemId,answered:true,refusal:false,figureMinor:12345,period,
          confidence:{dataPercent:100,modelPercent:null,percent:100},citation,
          parts:[{kind:'figure-period',figureMinor:12345,period},{kind:'coverage',accountLast4:[],...period},
            {kind:'gaps',entries:[]},{kind:'estimates',entries:[]},{kind:'how-to-check',text:'Compare the recorded total.'}],
          presentation:{question,figurePeriod:'$123.45 for November 1 through November 28',
            coverage:'One approved record',gaps:'No gaps in this record',estimates:'No estimates',
            sourceCheck:'Compare the recorded total.'}};
      },
      async readOnlyCheckup(request) {
        assert.equal(request.readOnly,true);
        return {verified:true,readOnly:true,writes:0,...same};
      },
      async reopenSameBrain(request) { return {verified:request.brainIdentity===brainIdentity,...same}; },
    },
  };
}

export async function runNumberedKitOperation(request) {
  const {operation,input,session} = request;
  const revision = input.revision;
  const pendingJourney = process.env.FIXTURE_PENDING_JOURNEY === '1';
  switch (operation) {
    case 'smoke':
      if (pendingJourney) return productOperation(request, { production: { smoke: async (_manifest, options) => {
        assert.equal(options.deferProjection, true);
        return { document_status: 'created', source_status: 'ready', vector_remaining: null,
          contains_customer_data: false, checked_via: 'deployed_authenticated_ingest', stored_identifiers: false };
      } } });
      return {status:'recorded'};
    case 'google': {
      assert.equal(input.scopes, 'drive,gmail,calendar');
      await browser(session, 'google','https://accounts.google.com/o/oauth2/v2/auth?fixture=role',
        async () => { assert.equal(input.identity.accountId, accountId); });
      return {status:'verified',scopes:input.scopes};
    }
    case 'model':
      return {status:'configured',verified:true,connectionRefreshRequired:true};
    case 'connection': {
      const context = {manifestIdentity:input.identity.manifestIdentity,previewDigest:'c'.repeat(64),
        summary:[{changeKind:'replace',targetLabel:'Fixture connection'}]};
      await approve(session,'connection.preview',context,revision);
      await approve(session,'connection.replace',context,revision);
      return {status:'verified',manifestIdentity:context.manifestIdentity};
    }
    case 'journey':
      if (!pendingJourney) break;
      return productOperation(request, { production: {
        health: async () => ({ reachable: true, projectionReady: false, firstFilesStored: true }),
        connection: async () => ({ configured: true, ready: true }),
        ingest: async () => ({ created: 1, updated: 0, unchanged: 0, skipped: 0, docs_refused: 0, installerFilesRemaining: 0 }),
        answer: async () => assert.fail('A missing note must not trigger the first answer'),
      } });
    default:
      break;
  }
  return productOperation(request, {passkeyHttp:fakePasskey, journey:fixtureJourney});
}
