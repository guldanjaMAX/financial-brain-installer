import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cmdMigrate, readOwnerCheckupEvidence } from '../brain.mjs';
import { archiveDocumentsSql, fullScale } from './fixtures/answer-selfcheck-scale-1205.mjs';
import {updateFixture} from './fixtures/update-completion-1202.mjs';
import {VERSION, KEY, questions} from './fixtures/update-acceptance-1202.mjs';
import {readHelpRunEvidence,buildHelpEvidence,validHelpEvidence,helpSetupBinding} from '../help-evidence.mjs';
import {cmdMcpConfig, mcpRegistrationDescriptor, mcpRegistrationIsExact, wireAgents} from '../brain.mjs';
import worker from '../worker/src/index.js';
import {runOwnerCommand} from '../operations/owner-commands.mjs';

for (const {label, prefixes, windows = false, foreign} of [
  {label: 'stamped Mac prefixes', prefixes: ['.financial-brain-fixture-1127-2201/lib', '.financial-brain-fixture-1205-1853/lib']},
  {label: 'Windows FinancialBrain folders', prefixes: ['FinancialBrain', `FinancialBrain-v${VERSION}`], windows: true},
  {label: 'foreign command', foreign: 'command'},
  {label: 'foreign manifest', foreign: 'manifest'},
]) test(`update reconciles assistant registrations with ${label}`, {skip: windows && process.platform !== 'win32'}, async t => {
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  const baseUrl = 'https://brain.example.invalid';
  const [previous, current] = prefixes ?? ['.financial-brain-fixture-1127-2201/lib', '.financial-brain-fixture-1205-1853/lib'];
  function install(prefix) {
    const pkg = join(f.root, prefix, 'node_modules', 'brain-installer');
    const runtime = join(pkg, 'components', 'brain-mcp.mjs');
    mkdirSync(dirname(runtime), {recursive: true});
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({name: 'brain-installer', version: VERSION}));
    writeFileSync(runtime, 'throw new Error("This synthetic runtime must not execute");\n');
    return runtime;
  }
  const oldServer = install(previous);
  const serverPath = install(current);
  const desired = mcpRegistrationDescriptor(f.manifest(), f.manifestPath, {baseUrl, serverPath});
  const entry = {type: 'stdio', command: 'node', args: [oldServer], env: {...desired.env}};
  if (foreign === 'command') entry.command = 'fixture-custom-executable';
  if (foreign === 'manifest') entry.env.BRAIN_MANIFEST = join(f.root, 'other.manifest.json');

  const claudeConfigPath = join(f.root, '.claude.json');
  const codexConfigPath = join(f.root, '.codex', 'config.toml');
  const unrelated = 'owner_setting = "keep"\n';
  mkdirSync(dirname(codexConfigPath));
  writeFileSync(claudeConfigPath, JSON.stringify({owner_setting: 'keep', mcpServers: {[desired.name]: entry}}));
  writeFileSync(codexConfigPath, `${unrelated}[mcp_servers.${desired.name}]\n` +
    `command = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}\n\n` +
    `[mcp_servers.${desired.name}.env]\n` + Object.entries(entry.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`).join(''));

  const configs = [claudeConfigPath, codexConfigPath];
  const snapshot = () => configs.map(path => ({bytes: readFileSync(path), ino: statSync(path).ino}));
  const before = snapshot();
  const output = [];
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
  Object.assign(f.options, {
    // Exercise the actual update completion path with only local MCP writes.
    async cmdUpgrade() {
      const updated = f.manifest();
      updated.brain.version = VERSION;
      writeFileSync(f.manifestPath, JSON.stringify(updated));
      return {};
    },
    dailyRefreshOptions: {platform: 'linux'},
    reconcileExistingOwnerAgents: wireAgents,
    reportAgentRefreshOk: line => output.push(line),
    updateAgentOptions: {
      environment: {HOME: f.root, USERPROFILE: f.root, LOCALAPPDATA: f.root},
      claudeConfigPath, codexConfigPath, serverPath,
      adminKeyPersistencePlan: () => ({}), readAdminKeyDurably: () => KEY,
      verifyMcpRuntime(descriptor) {
        assert.deepEqual(descriptor.args, [serverPath]);
        return true;
      },
      runCommand(command, args) {
        if (args[0] === '--version') return {ok: true};
        assert.equal(command, 'codex');
        assert.deepEqual(args, ['mcp', 'get', desired.name]);
        const saved = readFileSync(codexConfigPath, 'utf8');
        const cmd = JSON.parse(saved.match(/^command = (.+)$/m)[1]);
        const env = [...saved.matchAll(/^(BRAIN_[A-Z_]+) = /gm)].map(([, name]) => `${name}=*****`);
        return {ok: true, stdout: `${desired.name}\ncommand: ${cmd}\nenv: ${env.join(', ')}\n`};
      },
    },
  });
  await f.run();
  const apply = () => cmdMcpConfig(f.manifestPath, {flags: {apply: true}, wireOptions: f.options.updateAgentOptions});
  if (foreign) {
    assert.match(f.closing.join('\n'), /Claude Code could not connect because that name is already in use/);
    assert.match(f.closing.join('\n'), /Codex could not connect to your Brain/);
    await assert.rejects(apply, /could not connect: Claude Code, Codex/);
    assert.deepEqual(snapshot(), before);
  } else {
    assert.ok(output.includes('Claude Code and Codex can now use Owner assistant access for this Brain, and the connection was verified'));
    assert.match(output.join('\n'), /Done\./);
    const claude = JSON.parse(readFileSync(claudeConfigPath, 'utf8'));
    assert.equal(claude.owner_setting, 'keep');
    assert.ok(mcpRegistrationIsExact(claude.mcpServers[desired.name], desired));
    const codex = readFileSync(codexConfigPath, 'utf8');
    assert.ok(codex.startsWith(unrelated));
    assert.ok(codex.includes(`args = ${JSON.stringify([serverPath])}\n`));
    const updated = snapshot();
    await f.run();
    assert.deepEqual(snapshot(), updated);
    configs.forEach((path, index) => writeFileSync(path, before[index].bytes));
    assert.deepEqual((await apply()).wired, ['Claude Code', 'Codex']);
    assert.deepEqual(snapshot().map(state => state.bytes), updated.map(state => state.bytes));
    const applied = snapshot();
    assert.deepEqual((await apply()).wired, ['Claude Code', 'Codex']);
    assert.deepEqual(snapshot(), applied);
  }
  assert.equal(output.join('\n').includes(KEY), false);
});

for (const kind of ['timeout', 'http']) {
  for (const persistent of [false, true]) test(`post-deploy ${kind} ${persistent ? 'remains pending after Done' : 'recovers before Done'}`, async t => {
    const sleeps = [];
    const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true },
      retrievalRetry: { attempts: 1, spacingMs: 5000 }, sleepImpl: async ms => { sleeps.push(ms); } });
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/api/rag/unified' && questions.includes(JSON.parse(init.body).q)) {
        assert.ok(f.events.includes('deploy:active') && f.events.includes('health:exact'));
        calls.push(JSON.parse(init.body).q);
        if (persistent || calls.length === 1) {
          if (kind === 'timeout') throw Object.assign(new Error('synthetic private latency'), { name: 'TimeoutError' });
          // An error may contain partial rows. HTTP failure still needs a retry.
          return Response.json({ results: [{ doc_uid: 'upload:partial' }] }, { status: 503 });
        }
      }
      return f.transport.fetchImpl(url, init);
    });
    const output = [];
    t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
    let error;
    try { await f.run(); } catch (caught) { error = caught; }
    t.diagnostic(JSON.stringify({ kind, persistent, calls: calls.length, sleeps, failed: Boolean(error), history: f.history().at(-1)?.status }));
    assert.ok(calls.length >= 2, 'the first real acceptance probe and its retry were both reached');
    assert.equal(calls[0], calls[1], 'retry the same saved question');
    assert.equal(sleeps[0], 5000, 'give the deployed Worker time to recover');
    assert.equal(error, undefined, 'answer verification cannot fail a completed update');
    if (persistent) {
      assert.equal(f.history().at(-1).status, 'acceptance_failed');
      assert.match(output.join('\n'), /Done\./);
    } else {
      assert.equal(f.reports.at(-1).passed, true);
      assert.equal(f.history().at(-1).status, 'verified');
      assert.match(output.join('\n'), /Done\./);
    }
  });
}

for (const persistent of [false, true]) test(`real update ${persistent ? 'says Done with a pending' : 'says Done after a recovered'} money self-check`, async t => {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
  f.options.selfcheckReaders = { bank: async () => [], sources: async () => [],
    secrets: async () => ['ADMIN_KEY'], claude: async () => ({ present: false }) };
  f.options.selfcheckCheckpointOptions = { directory: f.root + '/selfcheck', macAcl() {}, windowsAcl() {} };
  const calls = [], sleeps = [], output = [];
  f.options.answerSelfcheckOptions = { resolveKey: () => KEY, sleep: async ms => { sleeps.push(ms); },
    request: async (_url, init, transport) => {
      assert.ok(f.events.includes('assistants:refresh'), 'post-update money checks run after local completion');
      assert.equal(transport.timeoutMs, 45000);
      const { question } = JSON.parse(init.body); calls.push(question);
      const cold = persistent || calls.length === 1;
      return Response.json({ protocol: 2, checked_at: '2026-12-02T12:00:00.000Z', document: question === 1 ? !cold : null,
        ...(question === 1 && cold ? { document_retryable: true } : {}),
        money: [{ question, pass: !cold, difference: cold ? 'unknown' : 'none', confidence: cold ? 'unknown' : 'High',
          coverage: cold ? 'incomplete' : 'verified', ...(cold ? { reason: 'query_timeout' } : {}) }] });
    } };
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
  await f.run();
  assert.deepEqual(calls, persistent ? Array.from({length: 10}, (_, i) => Array(5).fill(i + 1)).flat()
    : [1,1,2,3,4,5,6,7,8,9,10]);
  assert.deepEqual(sleeps, persistent ? Array.from({length: 10}, () => [10000, 20000, 30000, 40000]).flat() : [10000]);
  assert.match(output.join('\n'), /^Done\./m);
  assert.match(persistent ? output.join('\n') : f.closing.join('\n'), persistent ? /Your update is in\. The remaining checks will run again after the next daily refresh/ : /Answer checks completed/);
  assert.doesNotMatch(f.closing.join('\n'), /confidence|High|\d+%/);
});

test('update finishes local work and says Done with one note when the source recheck stays unavailable', async t => {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
  f.options.updateReadRetryOptions = { sleep: async () => {} };
  const completion = [];
  f.options.reportUpdateCompletion = result => completion.push(result);
  let reads = 0;
  f.options.readOwnerFreshness = async (manifest, base, updateRetry) => (await readOwnerCheckupEvidence(manifest, base, {
    resolveKey: () => KEY, updateRetry, request: async url => {
      assert.equal(new URL(url).pathname, '/api/admin/brain/freshness');
      reads++;
      return new Response(null, { status: 502 });
    },
  })).sources;
  await f.run();
  assert.equal(reads, 5);
  assert.equal(f.state().enabled, true);
  assert.ok(f.events.includes('assistants:refresh'));
  assert.match(completion.at(-1).message, /Your update is in\. The remaining checks will run again after the next daily refresh/);
  assert.equal(completion.at(-1).recheckScheduled, true);
  assert.equal(completion.at(-1)?.status, 'attention');
  assert.match(completion.at(-1).message, /^Done\./);
});

for (const throughSchema of [88, 94, 95, 96, 97]) test(`ledger ${throughSchema} update reaches schema 106 once and says Done after the Worker answer checks`, async t => {
  const resume = throughSchema === 94;
  const f = updateFixture(t, { throughSchema, recordedSchema: 88, resume,
    ...(resume ? { installedVersion: VERSION } : {}),
    acceptanceOptions: { healthyRetrieval: true } });
  const query = (sql, params) => f.options.upgradeOptions.d1Query(null, null, sql, params);
  const schema = async () => (await query('SELECT schema_version FROM install_state WHERE id=1')).results[0].schema_version;
  const ledger = async () => (await query('SELECT * FROM schema_migrations ORDER BY version')).results;
  const before = await ledger();
  assert.equal(await schema(), 88);
  assert.equal(before.at(-1).version, throughSchema);
  assert.equal(f.state().enabled, !resume);
  const citationIndex = "SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_documents_answer_selfcheck_newest'";
  assert.equal((await query(citationIndex)).results.length, throughSchema >= 97 ? 1 : 0);
  await query(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at)
    VALUES ('business','Synthetic business','business','owner_stated','confirmed','2026-11-01')`);
  for (const kind of ['checking', 'savings']) {
    await query(`INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,feed_mode,provenance,basis_state,recorded_at)
      VALUES (?,'business',?,?,'asset','live','owner_stated','confirmed','2026-11-01')`, [kind, kind, kind]);
    await query(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at)
      VALUES (?,'2026-11-30',918273,'USD','owner_stated','confirmed','2026-12-01')`, [kind]);
  }
  await query(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,payee,provenance,basis_state,recorded_at)
    VALUES ('synthetic-income-oct','checking','2026-10-29',24680,'inflow','Synthetic payer','owner_stated','confirmed','2026-12-01'),
      ('synthetic-income-nov','checking','2026-11-29',24680,'inflow','Synthetic payer','owner_stated','confirmed','2026-12-01')`);
  await query(`INSERT INTO documents(doc_uid,source,source_id,title,uri,ingested_at,content_hash)
    VALUES ('synthetic-doc','gmail','synthetic-doc','Quantized citation witness','https://example.invalid/doc',1793491200001,'synthetic-doc')`);
  await query(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title)
    VALUES ('synthetic-chunk','synthetic-doc',0,'Synthetic document body','gmail','Quantized citation witness')`);

  const archiveDocuments = fullScale ? 190_540 : 510;
  const archiveChunks = fullScale ? 1_905_410 : 5_100;
  await query('BEGIN');
  for (let start = 1; start <= archiveDocuments; start += 100_000) {
    await query(archiveDocumentsSql, [start, Math.min(start + 99_999, archiveDocuments)]);
  }
  for (let start = 1; start <= archiveChunks; start += 100_000) {
    await query(`WITH RECURSIVE ids(n) AS (
        VALUES(?) UNION ALL SELECT n+1 FROM ids WHERE n<?
      ), archive AS (
        SELECT n, (n-1) % ${archiveDocuments} + 1 AS doc, (n-1) / ${archiveDocuments} AS ix FROM ids
      )
      INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title)
      SELECT 'archive-chunk-'||n, 'archive-'||doc, ix, 'Archive text',
        CASE WHEN doc%2=0 THEN 'gmail' ELSE 'drive' END, 'Synthetic archive'
      FROM archive`, [start, Math.min(start + 99_999, archiveChunks)]);
  }
  await query('COMMIT');
  const countCorpus = async () => ({ ...(await query(`SELECT
    (SELECT count(*) FROM documents) AS documents, (SELECT count(*) FROM chunks) AS chunks`)).results[0] });
  const corpus = { documents: archiveDocuments + 2, chunks: archiveChunks + 1 };
  assert.deepEqual(await countCorpus(), corpus);

  const sleeps = [], statements = [], outcomes = [];
  let overloads = 0;
  const { d1Query, resolveAccount } = f.options.upgradeOptions;
  const migrate = async (path, settings) => {
    f.events.push('migration');
    const outcome = await cmdMigrate(path, { ...settings, silent: true, resolveAccount,
      migrationIntentDirectory: join(f.root, 'intents'),
      migrationPoll: { sleep: async ms => { sleeps.push(ms); } },
      d1Query: async (account, database, sql, params, queryOptions) => {
        statements.push(sql);
        if (resume && sql === 'SELECT 1' && overloads === 0) {
          overloads++;
          throw Object.assign(new Error('7429: D1 DB is overloaded. Too many resources consumed within a 10 second window.'), {
            status: 429, cloudflareErrorCodes: [7429],
          });
        }
        return d1Query(account, database, sql, params, queryOptions);
      },
    });
    outcomes.push(outcome);
    return outcome;
  };
  f.options.upgradeOptions.cmdMigrate = migrate;

  const citationQueries = [];
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => query(sql, params),
    first: async () => (await query(sql, params)).results[0] ?? null,
  });
  const env = { STORAGE: 'd1', ADMIN_KEY: KEY, BRAIN_TIMEZONE: 'UTC', DB: {
    prepare(sql) {
      if (sql.includes('SELECT doc_uid,source,title FROM documents')) citationQueries.push(sql);
      return statement(sql);
    },
    batch: async statements => Promise.all(statements.map(item => item.all())),
  } };
  f.options.selfcheckReaders = { bank: async () => [], sources: async () => [],
    secrets: async () => ['ADMIN_KEY'], claude: async () => ({ present: false }) };
  f.options.selfcheckCheckpointOptions = { directory: f.root + '/selfcheck', macAcl() {}, windowsAcl() {} };
  const receipts = [];
  f.options.answerSelfcheckOptions = { resolveKey: () => KEY, request: async (url, init) => {
    assert.equal(await schema(), 106);
    assert.equal((await query(citationIndex)).results.length, 1);
    const clock = t.mock.method(Date, 'now', () => Date.parse('2026-12-05T19:00:00Z'));
    try {
      const response = await worker.fetch(new Request(url, init), env, {});
      receipts.push(await response.clone().json());
      return response;
    } finally { clock.mock.restore(); }
  } };
  const output = [];
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
  await f.run();
  assert.deepEqual(outcomes, [{ applied: 106 - throughSchema, schemaVersion: 106 }]);
  const after = await ledger();
  assert.deepEqual(after.slice(0, throughSchema), before);
  assert.deepEqual(after.slice(throughSchema).map(row => row.version),
    Array.from({ length: 106 - throughSchema }, (_, i) => throughSchema + i + 1));
  assert.equal(after[94].name, '0095_answer_selfcheck_newest');
  assert.equal(after[96].name, '0097_answer_selfcheck_citation_index');
  assert.equal(after.at(-2).name, '0105_feed_replaces_import');
  assert.equal(after.at(-1).name, '0106_folder_photo_originals');
  assert.deepEqual(sleeps, resume ? [10_000] : []);
  assert.equal(overloads, resume ? 1 : 0);
  assert.equal(statements.filter(sql => sql === 'SELECT 1').length, throughSchema >= 95 ? 0 : resume ? 2 : 1);
  assert.equal(statements.filter(sql => /CREATE INDEX.*idx_documents_answer_selfcheck_newest/iu.test(sql)).length, throughSchema < 97 ? 1 : 0,
    'migration 97 must actually create the ordering index');
  assert.deepEqual(await migrate(f.manifestPath), { applied: 0, schemaVersion: 106 });
  assert.deepEqual(await ledger(), after);
  assert.deepEqual(await countCorpus(), corpus);
  assert.equal(f.state().enabled, true);
  assert.equal(f.transaction(), null);
  t.diagnostic(JSON.stringify({ ...corpus, ledgerBefore: throughSchema, applied: outcomes[0].applied,
    retryWaitsMs: sleeps, repeatApplied: outcomes[1].applied, dailyResumed: f.state().enabled }));
  t.diagnostic(JSON.stringify(receipts.map(({ document, money }) => ({
    document, checks: money.map(({ question, pass, reason_code }) => ({ question, pass, reason_code })),
  }))));
  assert.deepEqual(receipts.flatMap(receipt => receipt.money.map(({ question, pass }) => [question, pass])),
    Array.from({ length: 10 }, (_, i) => [i + 1, true]));
  assert.equal(receipts[0].document, true);
  assert.equal(citationQueries.length, 1);
  assert.match(citationQueries[0], /INDEXED BY idx_documents_answer_selfcheck_newest/u);
  assert.equal(citationQueries.filter(sql => !sql.includes(' INDEXED BY ')).length, 0,
    'the migrated citation check must not fall back to the corpus sort');
  assert.equal(f.history().at(-1).status, 'verified');
  assert.equal(f.recordedVersion(), VERSION);
  const done = output.find(line => line.startsWith('Done.'));
  assert.ok(done, 'the verified update printed Done');
  t.diagnostic(done);
});

const checkerReason = 'The documents do not provide direct evidence of the $2,000 payment.';
const withCheckerReason = payload => ({
  ...payload,
  evidence_gate: { ...payload.evidence_gate, reason: checkerReason },
});

test('a checker reason alone finishes a stopped update with one check needing attention', async t => {
  const f = updateFixture(t, {
    resume: true,
    acceptanceOptions: { healthyRetrieval: true, answerEdit: withCheckerReason },
  });
  const output = [];
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));

  await f.run();

  const report = f.reports.at(-1);
  assert.equal(report.passed, true);
  assert.deepEqual(report.results.filter(row => row.name === 'think response contract').map(row => row.status), ['warn']);
  assert.equal(f.recordedVersion(), VERSION);
  assert.equal(f.manifest().brain.version, VERSION);
  assert.equal(f.state().enabled, true);
  assert.equal(f.transaction(), null);
  assert.deepEqual(f.assistants, { 'Claude Code': VERSION, Codex: VERSION });
  assert.equal(f.history().at(-1).status, 'verified');
  assert.ok(f.writer.receipts.some(receipt => receipt.acceptance_diagnostics?.some(row =>
    row.name === 'think response contract' && row.status === 'warn')));
  assert.match(output.join('\n'), /Done\..*\nYour update is in\. The remaining checks will run again after the next daily refresh/u);
  assert.doesNotMatch(output.join('\n'), /passed its checks|\$2,000/u);
  const evidence = readHelpRunEvidence({ home: f.root, brainHost: 'brain.example.invalid' });
  assert.ok(evidence && validHelpEvidence(evidence.diagnostics));
  const note = buildHelpEvidence({ diagnostics: { run_evidence: evidence } }, Date.parse('2026-12-02T12:00:00Z'));
  assert.match(note, /result: completed/u);
  assert.doesNotMatch(note, /result: failed|\$2,000/u);
});

for(const [label,settings,expectedRow] of [
  ['answer contract',{acceptanceOptions:{answerEdit:p=>({...p,answer_contract:{kind:'document',rung:4}})}},'think response contract'],
  ['answer explanation alongside checker wording', {
    acceptanceOptions: {
      healthyRetrieval: true,
      answerEdit: payload => ({ ...withCheckerReason(payload), explanation: 'Rent is $9,999 per month.' }),
    },
  }, 'think response contract'],
  ['legacy refusal',{acceptanceOptions:{answerEdit:()=>({mode:'think',answer:'The documents do not answer the question.',results:[],citations:[],gaps:[],model:'fixture-model',evidence_gate:{supported:false,complete:false,evidence:[]},degraded:'bounded-keyword',degraded_reason:'bounded-keyword-recovery-failed'})}},'think response contract'],
  ['exact raw readiness profile',{acceptanceOptions:{ready:false}},'semantic index is query-ready'],
  ['acceptance transport exception',{acceptanceThrows:true},'full acceptance test'],
])test(`hard ${label} failure completes daily and both assistants and ends Done with retained evidence`,async t=>{
  const f=updateFixture(t,settings);
  const completed = [];
  f.options.reportUpdateCompletion = result => completed.push(result);
  await f.run();
  assert.ok(f.events.includes('acceptance'),'the failing acceptance decision was reached');
  assert.ok(f.events.includes('migration')&&f.events.includes('deploy:active')&&f.events.includes('health:exact'));
  assert.equal(f.state().enabled,true,'no owner is left paused after verified runtime');
  assert.equal(f.transaction(),null,'the real durable daily fence was cleared after readback');
  assert.deepEqual(f.assistants,{'Claude Code':VERSION,Codex:VERSION});
  assert.equal(f.recordedVersion(),VERSION);assert.equal(f.manifest().brain.version,VERSION);
  assert.equal(completed.length, 1);
  assert.match(completed[0].message, /^Done\./u);
  assert.equal(completed[0].updateComplete, true);
  assert.equal(completed[0].status, 'attention');
  assert.doesNotMatch(completed[0].message, /passed its checks|private|confidence|\d+%|paused/iu);
  assert.ok(f.writer.receipts.some(r=>r.acceptance_failures?.some(row=>row.name===expectedRow)),'bookmark records the exact safe failing row');
  const evidence=readHelpRunEvidence({home:f.root,brainHost:'brain.example.invalid'});
  assert.ok(evidence&&validHelpEvidence(evidence.diagnostics));
  const note=buildHelpEvidence({diagnostics:{run_evidence:evidence}},Date.parse('2026-12-02T12:00:00Z'));
  assert.match(note,new RegExp('Update acceptance: '+expectedRow));
  assert.match(note,/result: completed/u);assert.doesNotMatch(note,/synthetic private|Synthetic saved|confidence|\d+%/iu);
  assert.equal(f.history().at(-1).status,'acceptance_failed','history cannot claim verified acceptance');
});
for(const stage of ['migration','deployment','health'])test(`${stage} failure retains the recovery fence instead of treating runtime as safe`,async t=>{
  const f=updateFixture(t);f.fault(stage);
  await assert.rejects(f.run);
  assert.ok(f.events.some(e=>e===stage||e.startsWith(stage==='deployment'?'deploy:':'health:')),'negative decision reached');
  assert.equal(f.events.includes('assistants:refresh'),false);
  assert.equal(f.state().enabled,false);
  assert.ok(f.transaction(),'unsafe remote state retains its durable fence');
});

const FDA_UPDATE_LINE = 'One switch to turn on: in System Settings > Privacy & Security > Full Disk Access, turn on "Financial Brain Messages". Messages capture then resumes by itself within a minute.';

test('FINISHOK a failed final lifecycle proof still withholds Done', async t => {
  const {withBrainLifecycleLockWait, BrainLifecycleLockError} = await import('../operations/brain-lifecycle-lock.mjs');
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  let reached = 0;
  const completed = [];
  f.options.reportUpdateCompletion = value => completed.push(value);
  f.options.withBrainLifecycleLockWait = async (coordinates, task) => {
    await withBrainLifecycleLockWait(coordinates, task);
    reached++;
    throw new BrainLifecycleLockError('brain_lifecycle_lost', 'fixture final lifecycle proof failed');
  };
  await assert.rejects(f.run(), {supportCode: 'UPGRADE_FAILED'});
  assert.equal(reached, 1, 'the final lifecycle decision was reached after the actual update');
  assert.ok(f.events.includes('assistants:refresh'));
  assert.equal(completed.length, 0, 'optional-finish recovery never overrides lost lifecycle authority');
});

test('FINISHOK an unexpected optional capture finish error still reports the completed update', async t => {
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  const manifest = f.manifest(); manifest.corpora.imessage = {enabled: true};
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  let reached = 0;
  const completion = [];
  Object.assign(f.options, {platformName: 'darwin', reportUpdateCompletion: value => completion.push(value),
    registerImessageCapture: async () => {reached++; throw new Error('private fixture finish failure');}});
  let error;
  try {await f.run();} catch (caught) {error = caught;}
  assert.equal(reached, 1, 'the optional finish decision was reached');
  assert.equal(f.state().enabled, true);
  assert.deepEqual(f.assistants, {'Claude Code': VERSION, Codex: VERSION});
  assert.equal(f.manifest().brain.version, VERSION);
  assert.equal(error, undefined);
  assert.match(completion[0].message, /^Done\./u);
  assert.equal(completion[0].recheckScheduled, true);
  assert.doesNotMatch(completion[0].message, /passed its checks|private fixture/u);
});

test('FINISHOK a missing original connection receipt cannot turn a pending comparison into success', async t => {
  const {openUpdateSelfcheck} = await import('../operations/update-selfcheck.mjs');
  const {recheckPendingUpdateFinishChecks} = await import('../brain.mjs');
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  let reads = 0;
  f.options.selfcheckReaders = {bank: async () => {
    if (f.events.includes('deploy:active')) {reads++; throw Object.assign(new Error('fixture'), {status: 502});}
    return [];
  }, sources: async () => [], secrets: async () => ['ADMIN_KEY'],
  daily: async () => ({present: true, enabled: true, schedule: ['09:00', 1, true]}), claude: async () => ({present: true, points_here: true})};
  const checkpoint = {directory: join(f.root, 'selfcheck'), macAcl() {}, windowsAcl() {}};
  f.options.selfcheckCheckpointOptions = checkpoint;
  await f.run();
  assert.ok(reads > 1, 'the unfinished original bank proof and its retries were reached');
  const saved = openUpdateSelfcheck(f.manifest().infrastructure.cloudflare.account_id,
    f.manifest().infrastructure.cloudflare.d1_database_id, checkpoint);
  assert.ok(saved.before, 'the pending update really retained its original baseline');
  saved.clear(); // Inject loss of the original private proof, through its real store.
  const result = await recheckPendingUpdateFinishChecks(f.manifestPath, {...f.options,
    verifyUpdateFinishRuntime: async () => {}, runFinishAcceptance: f.options.upgradeOptions.cmdTest,
    readFinishedBrainForRecheck: async () => ({finished: true}),
    answerSelfcheckOptions: {resolveKey: () => KEY, request: async () => Response.json({document: true,
      money: Array.from({length: 10}, (_, i) => ({question: i + 1, pass: true, difference: 'none', confidence: 'High', coverage: 'verified'}))})},
  });
  assert.equal(result.state, 'not_finished');
  assert.equal(result.pending, true);
  assert.equal(f.state().enabled, true);
});

for (const phase of ['assistants_complete', 'acceptance_checked', 'local_complete', 'complete']) {
  test(`FINISHOK a thrown ${phase} receipt cannot fail the finished runtime`, async t => {
    const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
    let reached = 0;
    const completed = [];
    f.options.reportUpdateCompletion = value => completed.push(value);
    f.options.updateProgressOptions = {home: f.root, macAcl() {}, windowsAcl() {}, afterCheckpoint: async at => {
      if (at === phase) {reached++; throw new Error('private fixture receipt failure');}
    }};
    let error;
    try {await f.run();} catch (caught) {error = caught;}
    assert.equal(reached, 1, 'the durable receipt decision was reached');
    assert.equal(f.state().enabled, true);
    assert.equal(f.transaction(), null);
    assert.deepEqual(f.assistants, {'Claude Code': VERSION, Codex: VERSION});
    assert.equal(error, undefined);
    assert.match(completed[0].message, /^Done\./u);
  });
}

test('FINISHOK Done clears the captured stale upgrade issue through the actual update entry', async t => {
  const {recordSupportEvent, previewSupportJournal} = await import('../support-journal.mjs');
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  const settings = {root: f.root, now: new Date('2026-12-02T12:00:00Z'),
    resolutionScope: helpSetupBinding(f.manifestPath, f.manifest())};
  f.options.supportJournalOptions = settings;
  const issue = recordSupportEvent({command: 'update', source: 'installer', errorCode: 'UPGRADE_FAILED'}, settings);
  const path = join(f.root, '.brain/support/events', issue.event_id + '.json');
  const before = readFileSync(path);
  assert.match(previewSupportJournal(settings), /UPGRADE_FAILED/u);
  await f.run();
  assert.doesNotMatch(previewSupportJournal(settings), /UPGRADE_FAILED/u);
  assert.deepEqual(readFileSync(path), before);
  assert.ok(f.events.includes('assistants:refresh') && f.state().enabled);
});

test('FINISHOK a real mismatch sends only the fixed help note once through the normal Worker sender', async t => {
  const {sendHelpNote} = await import('../worker/src/lib/help-note.js');
  const {UPDATE_MISMATCH_HELP_NOTE} = await import('../operations/update-finish-checks.mjs');
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  const manifest = f.manifest();
  manifest.operations.help_reply_to = 'owner@example.invalid';
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  const received = [], completion = [];
  let answerReads = 0, quotaClaims = 0;
  f.options.selfcheckReaders = {bank: async () => [], sources: async () => [], secrets: async () => ['ADMIN_KEY'],
    daily: async () => ({present: true, enabled: true, schedule: ['09:00', 1, true]}), claude: async () => ({present: true, points_here: true})};
  f.options.selfcheckCheckpointOptions = {directory: join(f.root, 'selfcheck'), macAcl() {}, windowsAcl() {}};
  f.options.reportUpdateCompletion = value => completion.push(value);
  f.options.answerSelfcheckOptions = {resolveKey: () => KEY, request: async (url, init) => {
    if (new URL(url).pathname.endsWith('/help-note')) {
      const env = {DB: {prepare: () => ({bind: () => ({first: async () => {quotaClaims++; return {request_count: 1};}})})}};
      return Response.json(await sendHelpNote(env, JSON.parse(init.body), {fetch: async (_target, request) => {
        const payload = JSON.parse(request.body); received.push(payload);
        return Response.json({ok: true, reference_id: payload.reference_id});
      }}));
    }
    answerReads++;
    return Response.json({document: true, money: Array.from({length: 10}, (_, i) => ({question: i + 1, pass: i !== 0,
      difference: i === 0 ? 'large' : 'none', confidence: 'High', coverage: 'verified', detail: 'private fixture 749.51'}))});
  }};
  await f.run();
  await f.run();
  assert.equal(answerReads, 2);
  assert.equal(quotaClaims, 1, 'the real help sender quota decision was reached once');
  assert.equal(received.length, 1);
  assert.equal(received[0].note, UPDATE_MISMATCH_HELP_NOTE);
  assert.equal(received[0].reply_to, 'owner@example.invalid');
  assert.doesNotMatch(JSON.stringify(received), /private fixture|749\.51|High|confidence/u);
  for (const result of completion) {
    assert.match(result.message, /^Done\..*\nPlease ask your installer to review a money check\. A help note was sent\./u);
  }
  assert.doesNotMatch(f.closing.join('\n'), /money check|help note/iu);
});

test('a limited payer disagreement keeps the private issues and one owner advisory', async t => {
  const f = updateFixture(t, {installedVersion: '0.4.51', acceptanceOptions: {healthyRetrieval: true}});
  const journal = [], calls = [], completed = [];
  f.options.selfcheckReaders = {bank: async () => [], sources: async () => [],
    secrets: async () => ['ADMIN_KEY'], claude: async () => ({present: false})};
  f.options.selfcheckCheckpointOptions = {directory: join(f.root, 'selfcheck'), macAcl() {}, windowsAcl() {}};
  f.options.reportUpdateCompletion = result => completed.push(result);
  f.options.recordAnswerSelfcheckNote = event => {
    journal.push(event);
    return {event_id: 'evt_' + 'a'.repeat(32)};
  };
  f.options.answerSelfcheckOptions = {resolveKey: () => KEY, request: async (_url, init) => {
    const {question} = JSON.parse(init.body);
    calls.push(question);
    return Response.json({protocol: 2, checked_at: '2026-12-17T12:00:00.000Z',
      document: question === 1 ? false : null, document_not_finished: question === 1,
      money: [{question, pass: question === 7, confidence: 'Low',
        difference: [4, 7].includes(question) ? 'none' : 'unknown',
        coverage: question === 4 ? 'no_records' : [5, 7].includes(question) ? 'limited' : 'incomplete',
        ...(question === 5 ? {reason_code: 'RESULT_KEYS_MISMATCH'} : {})}]});
  }};
  await f.run();
  assert.deepEqual(calls, [1,2,3,4,5,6,7,8,9,10]);
  assert.deepEqual(journal.map(e => e.answerSelfcheck.question), [1,2,3,4,5,6,8,9,10,'document']);
  for (const e of journal) assert.equal(e.errorCode, e.answerSelfcheck.question === 5
    ? 'SAFETY_REVIEW_REQUIRED' : 'UPDATE_SELFCHECK_NOT_CHECKED');
  assert.equal(completed[0].finishChecks, 'mismatch');
  assert.equal(completed[0].recheckScheduled, true);
  const output = [...f.closing, ...f.guidance, ...completed.map(r => r.message)].join('\n');
  assert.deepEqual(output.split('\n').filter(line => /money check|needs a review|help note|support note/iu.test(line)),
    ['Please ask your installer to review a money check. No help note was sent.']);
  assert.doesNotMatch(output, /passed its checks|SAFETY_REVIEW_REQUIRED|UPDATE_SELFCHECK|RESULT_KEYS|confidence/iu);
});

test('FINISHOK switches tool launchers before daily restoration and all finish observations', async t => {
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  f.options.activateCurrentLaunchers = () => {
    assert.equal(f.manifest().brain.version, VERSION);
    f.events.push('tools:current');
  };
  await f.run();
  const switched = f.events.indexOf('tools:current');
  assert.ok(switched > f.events.indexOf('migration'), 'the actual tool switch was reached after migration');
  assert.ok(switched < f.events.indexOf('daily:true'), 'a daily task cannot resume against the old tool launcher');
  assert.ok(switched < f.events.indexOf('assistants:refresh'));
  assert.ok(switched < f.events.indexOf('acceptance'));
});

test('FINISHOK an expired acceptance observation cannot dispatch another request', async () => {
  const {Acceptance} = await import('../acceptance.mjs');
  const {profileFetch} = await import('./fixtures/update-acceptance-1202.mjs');
  const transport = profileFetch({healthyRetrieval: true});
  const controller = new AbortController();
  let reads = 0;
  const suite = new Acceptance({base: 'https://brain.example.invalid', adminKey: KEY, manifest: {}, signal: controller.signal,
    fetchImpl: async (...args) => {reads++; controller.abort(); return transport.fetchImpl(...args);}});
  await assert.rejects(suite.run(), {name: 'AbortError'});
  assert.equal(reads, 1, 'expiry was reached after the first real request and prevents every later dispatch');
});

test('FINISHOK the next daily refresh retries the saved checks without updating or reconnecting again', async t => {
  const {recheckPendingUpdateFinishChecks} = await import('../brain.mjs');
  const {openUpdateFinishRecheck} = await import('../operations/update-finish-checks.mjs');
  const {runDailyRefreshCli} = await import('../operations/daily-refresh-run.mjs');
  const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
  let unavailable = true, bankReads = 0, dailySources = 0, rechecks = 0, sourceLease = false, freshnessReads = 0;
  const values = {bank: [], secrets: ['ADMIN_KEY'], sources: [], daily: {present: true, enabled: true, schedule: ['09:00', 1, true]},
    claude: {present: true, points_here: true}};
  Object.assign(f.options, {
    selfcheckReaders: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, async () => {
      if (key === 'bank' && f.events.includes('deploy:active')) {
        bankReads++;
        if (unavailable) throw Object.assign(new Error('fixture'), {status: 502});
      }
      return value;
    }])),
    selfcheckCheckpointOptions: {directory: join(f.root, 'selfcheck'), macAcl() {}, windowsAcl() {}},
    updateFinishCheckOptions: {sleep: async () => {}},
    reportUpdateCompletion() {},
  });
  await f.run();
  assert.ok(bankReads > 1, 'the original post-update reader exhausted its retries');
  const pending = () => openUpdateFinishRecheck(f.manifestPath, f.manifest(), VERSION, {home: f.root}).pending();
  assert.equal(pending(), true);
  const before = [...f.events];
  unavailable = false;
  const retryOptions = {...f.options,
    verifyUpdateFinishRuntime: async () => {assert.equal(f.workerVersion(), VERSION);},
    runFinishAcceptance: f.options.upgradeOptions.cmdTest,
    answerSelfcheckOptions: {resolveKey: () => KEY, request: async () => Response.json({document: true,
      money: Array.from({length: 10}, (_, i) => ({question: i + 1, pass: true, difference: 'none', confidence: 'High', coverage: 'verified'}))})},
    readFinishedBrainForRecheck: async () => ({finished: true, missing: []}),
  };
  const plan = await f.options.dailyRefreshOptions.planDailyRefresh();
  const maintenance = [];
  const run = () => runDailyRefreshCli(f.manifestPath, {
    home: f.root, platform: 'darwin', principal: 'uid:501', silent: true,
    brainModule: {cmdDedupe: async (path, options) => {
      maintenance.push({path, sourceLease, daily:options.daily, confirm:options.confirm});
    }, recheckPendingUpdateFinishChecks: async path => {
      assert.equal(sourceLease, false, 'the source lease was released before the finish recheck');
      rechecks++; return recheckPendingUpdateFinishChecks(path, retryOptions);
    }},
    buildPlan: async () => plan, readFreshness: async () => ({folder: {last_successful_run_at:
      ++freshnessReads === 1 ? '2026-12-02T12:00:00Z' : '2026-12-03T12:00:00Z'}}), readUpdateTransaction: () => null,
    now: () => new Date('2026-12-03T12:00:00Z'),
    acquireLock: () => {sourceLease = true; return {assertOwned() {}, release() {sourceLease = false;}};},
    runSource: async () => {dailySources++; return {status: 'complete'};},
    writeReceipt() {}, writeFailureLog() {}, reportHealth() {},
  });
  const result = await run();
  assert.equal(result.status, 'complete');
  assert.equal(dailySources, 1);
  assert.equal(rechecks, 1);
  assert.equal(pending(), false);
  assert.deepEqual(maintenance, [], 'a real finish check gets the whole run');
  await run();
  assert.deepEqual(maintenance, [{path:f.manifestPath, sourceLease:false, daily:true, confirm:true}]);
  for (const event of ['migration', 'deploy:active', 'daily:install', 'assistants:refresh']) {
    assert.equal(f.events.filter(row => row === event).length, before.filter(row => row === event).length, event);
  }
  assert.equal(f.state().enabled, true);
});

// Finish observations are advisory after the runtime, schema, native schedule
// and assistant bindings have independently read back. Each injected reader
// must actually run; the healthy native state is not replaced by a test result.
for (const category of ['bank', 'secrets', 'sources', 'daily', 'claude', 'acceptance', 'money', 'document', 'freshness', 'finished']) {
  for (const fault of ['timeout', '502', 'mismatch', 'throw']) {
    test(`FINISHOK ${category}/${fault} ends Done with the new runtime and daily on`, async t => {
      const f = updateFixture(t, {acceptanceOptions: {healthyRetrieval: true}});
      const completed = [], notes = [], calls = [], output = [];
      t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
      const healthy = {
        bank: [{ref: 'fixture-link', ok: true, state: 'connected'}],
        secrets: ['ADMIN_KEY'], sources: [{ref: 'fixture-source', ok: true}],
        daily: {present: true, enabled: true, schedule: ['09:00', 1, true]},
        claude: {present: true, points_here: true},
      };
      const changed = {bank: [], secrets: [], sources: [], daily: {present: false},
        claude: {present: true, points_here: false}};
      const inject = () => {
        calls.push({afterLocal: f.events.includes('assistants:refresh')});
        if (fault === 'timeout') throw Object.assign(new Error('private fixture failure'), {name: 'TimeoutError'});
        if (fault === '502') throw Object.assign(new Error('private fixture failure'), {status: 502});
        if (fault === 'throw') throw new Error('private fixture failure');
      };
      Object.assign(f.options, {
        selfcheckReaders: Object.fromEntries(Object.keys(healthy).map(key => [key, async () => {
          if (key === category && f.events.includes('deploy:active')) { inject(); return changed[key]; }
          return healthy[key];
        }])),
        selfcheckCheckpointOptions: {directory: join(f.root, 'selfcheck'), macAcl() {}, windowsAcl() {}},
        updateReadRetryOptions: {sleep: async () => {}},
        updateFinishCheckOptions: {sleep: async () => {}},
        reportUpdateCompletion: value => completed.push(value),
        sendUpdateMismatchNote: async note => {notes.push(note); return {status: 'sent', reference_id: 'FB-1234-1234-1234-1234'};},
      });
      if (category === 'acceptance') f.options.upgradeOptions.cmdTest = async (_path, options) => {
        f.events.push('acceptance'); inject();
        options.onOwnerAcceptance({passed: false, results: [{tier: 3, name: 'think response contract', status: 'fail',
          diagnostic: {reason_code: 'answer-unsupported-figure'}}]});
        throw new Error('private fixture failure');
      };
      if (['money', 'document'].includes(category)) f.options.answerSelfcheckOptions = {
        resolveKey: () => KEY,
        request: async (_url, init) => {
          const {question} = JSON.parse(init.body);
          const target = category === 'document' ? question === 1 : question === 2;
          if (target) inject();
          return Response.json({protocol: 2, checked_at: '2026-12-02T12:00:00.000Z',
            document: question === 1 ? !(target && fault === 'mismatch') : null,
            money: [{question, pass: !(category === 'money' && target && fault === 'mismatch'),
              difference: category === 'money' && target && fault === 'mismatch' ? 'large' : 'none',
              confidence: 'High', coverage: 'verified', reason_code: 'FIGURE_MISMATCH'}]});
        },
      };
      if (category === 'freshness') f.options.readOwnerFreshness = async () => {
        inject(); return [{name: 'fixture-source', kind: 'drive', state: 'broken'}];
      };
      if (category === 'finished') f.options.finishedBrainReaders = {
        daily: async () => {
          inject();
          return {plan: await f.options.dailyRefreshOptions.planDailyRefresh(), schedule: {
            installed: false, enabled: true, plan_matches_registered_definition: true,
            registered_runner_usable: true, registered_node_usable: true,
          }};
        },
        sources: async () => ({complete: true, sources: []}), claude: async () => ({reachable: true}),
        bank: async () => [{state: 'connected', ok: true}],
      };
      let error;
      const exitCode = await runOwnerCommand('owner-update', [f.manifestPath], {
        discover: () => ({path: f.manifestPath}), checkRuntime: () => true, write() {},
        runUpdate: async () => {
          try {await f.run();} catch (caught) {error = caught; throw caught;}
          return completed.at(-1);
        },
      });
      assert.ok(calls.length > 0, 'the injected finish decision was reached');
      assert.equal(f.state().enabled, true);
      assert.equal(f.transaction(), null);
      assert.equal(f.recordedVersion(), VERSION);
      assert.equal(f.manifest().brain.version, VERSION);
      assert.equal(f.workerVersion(), VERSION);
      assert.deepEqual(f.assistants, {'Claude Code': VERSION, Codex: VERSION});
      assert.equal(error, undefined, 'an advisory finish observation cannot fail the completed update');
      assert.equal(exitCode, 0, 'the real owner command exits zero for the completed update');
      assert.ok(calls.every(call => call.afterLocal), 'every finish probe follows daily restoration and assistant rebind');
      assert.equal(completed.length, 1);
      assert.match(completed[0].message, /^Done\./u);
      assert.doesNotMatch(completed[0].message + f.closing.join('\n'), /passed its checks|confidence|High|\d+%|private fixture/iu);
      assert.equal(notes.length, fault === 'mismatch' ? 1 : 0, 'only real mismatch dispatches the fixed help note');
      assert.equal(process.exitCode ?? 0, 0);
    });
  }
}

for (const platform of ['darwin', 'win32']) {
  for (const reason of ['full_disk_access_denied', 'capture_unverified', null]) {
    test(`update completion carries one Messages permission action only for a denied Mac proof: ${platform}/${reason}`, async t => {
      const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
      const manifest = f.manifest(); manifest.corpora.imessage = { enabled: true };
      writeFileSync(f.manifestPath, JSON.stringify(manifest));
      const output = [], completions = [];
      let released = false, scheduled = 0;
      t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
      Object.assign(f.options, {
        platform,
        withBrainLifecycleLockWait: async (_request, task) => {
          try { return await task({ assertOwned() {} }); } finally { released = true; }
        },
        registerImessageCapture: async () => ({ status: 'unchanged' }),
        reportUpdateCompletion: result => { completions.push(result); output.push(result.message); },
        reportUpdateGuidance: message => output.push(message),
        imessageRepair: {
          reserve: () => { assert.equal(released, true, 'capture must not run under the update lease');
            return { assertOwned() {}, release() {} }; },
          fence: () => null, optedIn: () => true,
          inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
          readWatermark: () => 1, executable: () => '/fixture/Financial Brain Messages',
          run: () => { scheduled++; return reason ? { reason } : { complete: true, highWater: 1, accepted: 0 }; },
        },
      });
      await f.run();
      assert.ok(f.events.includes('health:exact') && f.events.includes('acceptance'), 'real update decisions reached');
      assert.equal(scheduled, platform === 'darwin' ? 1 : 0, 'Windows never checks Messages');
      assert.equal(completions.length, 1);
      assert.equal(completions[0].status, 'verified', 'informational capture guidance creates no update admission gate');
      assert.match(completions[0].message, /^Done\./u);
      if (platform === 'darwin' && reason === 'full_disk_access_denied') {
        assert.equal(completions[0].ending, `Close Claude and open it again.\n${FDA_UPDATE_LINE}`, 'the quiet owner receipt carries the action');
        assert.equal(output.join('\n').split(FDA_UPDATE_LINE).length - 1, 1, 'one line, no trailing duplicate');
        assert.equal(output.at(-1), completions[0].ending, 'reopening comes first, then the one switch');
      } else assert.doesNotMatch(output.join('\n'), /One switch to turn on|Full Disk Access/u);
    });
  }
}
