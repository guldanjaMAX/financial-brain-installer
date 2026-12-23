import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdDoctor, cmdFinishedBrain, dispatchFinishedBrain, readFinishedBrain, readOwnerCheckupEvidence, mcpRegistrationDescriptor, runCliCommandWithCredentialBoundary } from '../brain.mjs';
import { checkFinishedBrain, evaluateFinishedBrain, finishedBrainLines } from '../operations/finished-brain.mjs';
import { createUpdateReadRetry } from '../operations/update-read-retry.mjs';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { REPORT_TOOLS } from '../worker/src/lib/saved-report-contract.js';
import { cliTestEnvironment } from './helpers/cli-test-environment.mjs';

const at = '2026-12-01T00:00:00.000Z';
const manifest = { corpora: { gmail: { enabled: true }, bank_feed: { enabled: false, not_wanted: true } } };
const healthy = () => ({
  daily: { plan: { enabled: true, ready: true }, schedule: { installed: true, enabled: true,
    verified: true, plan_matches_registered_definition: true, registered_node_usable: true, registered_runner_usable: true } },
  sources: { complete: true, sources: [{ name: 'gmail', kind: 'gmail', registered: true,
    receipt: { first_stored_ingest_at: at, latest_run: { outcome: 'failed' } } }] },
  bank: [], claude: { reachable: true },
});
const readers = evidence => Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, () => value]));

for (const gap of ['bank choice', 'first load']) test(`FINISHOK an unfinished ${gap} is not a contradictory finish proof`, async () => {
  const evidence = healthy();
  const wanted = structuredClone(manifest);
  if (gap === 'bank choice') wanted.corpora.bank_feed.not_wanted = false;
  else evidence.sources.sources[0].receipt = {};
  let calls = 0;
  const result = await checkFinishedBrain({manifest: wanted, finishOptions: {}, readers:
    Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, () => {calls++; return value;}]))});
  assert.equal(calls, 4, 'all real completion observations reached the gap decision');
  assert.equal(result.finished, false);
  assert.equal(result.finish_state, 'not_finished', 'missing choice or first-load proof cannot trigger an automatic mismatch notice');
});

test('checkup names unfinished installation even when all older checks pass', async t => {
  const root = mkdtempSync(join(tmpdir(), 'finished-brain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'brain.manifest.json');
  writeFileSync(path, JSON.stringify({ client: { slug: 'fixture' },
    brain: { domain: 'brain.example.invalid', worker_name: 'fixture' },
    infrastructure: { cloudflare: { account_id: '1'.repeat(32), storage: 'd1', d1_database_id: '2'.repeat(32), vectorize_index: 'fixture-index' } },
    corpora: { gmail: { enabled: true } } }));
  const lines = [];
  let reached = 0;
  const pass = () => ({ name: 'fixture check', status: 'ok', detail: 'checked' });
  const result = await cmdDoctor(path, {
    withAvailableCloudflareToken: fn => fn(),
    doctorRunAll: async () => { reached++; return [pass()]; },
    buildUpgradePauseCheck: pass, buildAnthropicWorkerSecretCheck: pass,
    buildChecksumDriftCheck: pass, checkBankFeedRedirect: pass, checkPrioritySlice: pass,
    readOwnerDaily: () => ({ present: false }), readOwnerFreshness: () => [],
    reportChecklist: line => lines.push(line),
    finishedBrainReaders: {
      daily: () => ({ plan: { enabled: true, ready: true }, schedule: { installed: false } }),
      sources: () => ({ complete: true, sources: [] }), bank: () => [], claude: () => ({ reachable: false }),
    },
  });
  assert.equal(reached, 1, 'real doctor checklist decision reached');
  assert.match(lines.join('\n'), /Brain finished: no\./u);
  assert.equal(result.finished, false);
  assert.deepEqual(result.missing.map(row => row.code), [
    'daily_missing', 'source_not_loaded', 'bank_choice_needed', 'claude_unreachable',
  ]);
});

test('all four observed requirements give one stable yes result; no latest-run freshness gate', async () => {
  const result = await checkFinishedBrain({ manifest, readers: readers(healthy()) });
  assert.deepEqual(result, { contract_version: 1, finished: true, missing: [] });
  assert.deepEqual(finishedBrainLines(result), ['Brain finished: yes.']);
});

for (const [title, edit, code] of [
  ['task absent', e => e.daily.schedule.installed = false, 'daily_missing'],
  ['task off', e => e.daily.schedule.enabled = false, 'daily_off'],
  ['manifest off', e => e.daily.plan.enabled = false, 'daily_off'],
  ['manifest changed despite verified flag', e => e.daily.schedule.plan_matches_registered_definition = false, 'daily_mismatch'],
  ['manifest plan not ready', e => e.daily.plan.ready = false, 'daily_mismatch'],
  ['runner missing', e => e.daily.schedule.registered_runner_usable = false, 'daily_mismatch'],
  ['runtime missing', e => e.daily.schedule.registered_node_usable = false, 'daily_mismatch'],
  ['inventory incomplete', e => e.sources.complete = false, 'sources_unchecked'],
  ['connected but never loaded', e => e.sources.sources[0].receipt = { latest_run: { outcome: 'completed' } }, 'source_not_loaded'],
  ['a started run is not a load', e => e.sources.sources[0].receipt = { first_ingest_observed_at: at, first_ingest_evidence: ['sync_run'] }, 'source_not_loaded'],
  ['malformed load date', e => e.sources.sources[0].receipt = { last_successful_run_at: 'not a date' }, 'source_not_loaded'],
  ['missing configured source', e => e.sources.sources = [], 'source_not_loaded'],
  ['unknown registration', e => e.sources.sources[0].registered = undefined, 'sources_unchecked'],
  ['missing MCP proof', e => e.claude = { present: true, points_here: true }, 'claude_unreachable'],
]) test(`completion remains no for ${title}`, () => {
  const evidence = healthy(); edit(evidence);
  const result = evaluateFinishedBrain(manifest, evidence);
  assert.equal(result.finished, false);
  assert.ok(result.missing.some(row => row.code === code), JSON.stringify(result));
});

// An empty calendar has nothing to store. Its own finished check is the proof.
const emptyCheck = { outcome: 'empty', started_at: at, finished_at: '2026-12-01T00:00:05.000Z',
  walk_complete: true, metrics_version: 1, provider_check_complete: true, files_seen: 0,
  docs_added: 0, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 };
const withSecondSource = (kind, run) => {
  const evidence = healthy();
  evidence.sources.sources.push({ name: kind, kind, registered: true, receipt: { latest_run: run } });
  return evaluateFinishedBrain(manifest, evidence);
};

for (const kind of ['calendar', 'drive', 'upload']) test(`an empty ${kind} source whose own check finished counts as loaded`, () => {
  assert.deepEqual(withSecondSource(kind, emptyCheck), { contract_version: 1, finished: true, missing: [] });
});

for (const [title, run] of [
  ['the check did not finish', { ...emptyCheck, walk_complete: false }],
  ['the calendar did not confirm its end', { ...emptyCheck, provider_check_complete: false }],
  ['the run failed', { ...emptyCheck, outcome: 'failed', docs_failed: 1 }],
  ['the run stopped early to go on later', { ...emptyCheck, outcome: 'partial', walk_complete: false, provider_check_complete: false }],
  ['the run has no end', { ...emptyCheck, finished_at: null }],
  ['there was no run', null],
]) test(`an empty source is not loaded when ${title}`, () => {
  const result = withSecondSource('calendar', run);
  assert.equal(result.finished, false);
  assert.deepEqual(result.missing, [{ code: 'source_not_loaded', message: 'Calendar has not loaded any records yet.', source_index: 2 }]);
});

test('each registered source, including a disabled provider, needs its own load proof', () => {
  const evidence = healthy();
  evidence.sources.sources.push({ name: 'second-private-source', kind: 'gmail', registered: true, receipt: {} });
  const result = evaluateFinishedBrain({ corpora: { bank_feed: { not_wanted: true } } }, evidence);
  assert.deepEqual(result.missing, [{ code: 'source_not_loaded', message: 'Gmail has not loaded any records yet.', source_index: 2 }]);
  assert.doesNotMatch(JSON.stringify(result), /second-private-source/u);
});

test('a loaded source with the wrong connector kind cannot satisfy a configured provider', () => {
  const evidence = healthy();
  evidence.sources.sources[0].kind = 'upload';
  const result = evaluateFinishedBrain(manifest, evidence);
  assert.equal(result.finished, false);
  assert.ok(result.missing.some(row => row.code === 'source_not_loaded'));
});

test('the watched-folder default uses the load registry source name and kind', () => {
  const evidence = healthy();
  evidence.sources.sources = [{ name: 'documents', kind: 'upload', registered: true, receipt: { first_stored_ingest_at: at } }];
  const m = { corpora: { local_folder: { enabled: true, path: '/fixture' }, bank_feed: { not_wanted: true } } };
  assert.equal(evaluateFinishedBrain(m, evidence).finished, true);
});

test('manifest folder legs and renamed providers are exact, without one-sided identifier normalization', () => {
  const m = { corpora: { upload: { enabled: true, folders: [{ source: 'one' }, { source: 'two' }] },
    outlook: { enabled: true, source: 'mail' }, bank_feed: { not_wanted: true } } };
  const evidence = healthy();
  evidence.sources.sources = ['one', 'two', 'mail'].map(name => ({ name, kind: name === 'mail' ? 'outlook' : 'upload', registered: true, receipt: { last_successful_run_at: at } }));
  assert.equal(evaluateFinishedBrain(m, evidence).finished, true);
  evidence.sources.sources[0].name = ' one';
  assert.equal(evaluateFinishedBrain(m, evidence).finished, false);
});

for (const [title, bank, config, finished, code] of [
  ['disabled by default is not an owner choice', [], { enabled: false }, false, 'bank_choice_needed'],
  ['explicit not wanted', [], { enabled: false, not_wanted: true }, true],
  ['enabled contradicts not wanted', [], { enabled: true, not_wanted: true }, false, 'bank_choice_needed'],
  ['connected with verified access', [{ state: 'connected', ok: true }], { enabled: true }, true],
  ['removed bank is absent', [{ state: 'removed', ok: true }], {}, false, 'bank_choice_needed'],
  ['broken access is not connected', [{ state: 'connected', ok: false }], {}, false, 'bank_choice_needed'],
  ['bank read unavailable', null, {}, false, 'bank_unchecked'],
]) test(`bank choice: ${title}`, () => {
  const evidence = healthy(); evidence.bank = bank;
  const result = evaluateFinishedBrain({ corpora: { ...manifest.corpora, bank_feed: config } }, evidence);
  assert.equal(result.finished, finished);
  if (code) assert.ok(result.missing.some(row => row.code === code));
});

test('all readers are reached and failures yield only closed owner words', async () => {
  const reached = [];
  const result = await checkFinishedBrain({ manifest: {}, readers: Object.fromEntries(
    ['daily', 'sources', 'bank', 'claude'].map(key => [key, () => {
      reached.push(key); throw new Error('private source /private/path credential-sentinel');
    }])) });
  assert.deepEqual(reached.sort(), ['bank', 'claude', 'daily', 'sources']);
  assert.deepEqual(result.missing.map(row => row.code), ['daily_unchecked', 'sources_unchecked', 'bank_unchecked', 'claude_unreachable']);
  assert.doesNotMatch(JSON.stringify(result), /private|path|sentinel|confidence|\d+%/iu);
});

test('Setup function and parsed CLI return identical JSON without writing the manifest', async t => {
  const root = mkdtempSync(join(tmpdir(), 'finished-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'brain.manifest.json');
  writeFileSync(path, JSON.stringify(manifest));
  const before = readFileSync(path);
  const options = { finishedBrainReaders: readers(healthy()) };
  const direct = await readFinishedBrain(path, options);
  const output = [];
  const result = await dispatchFinishedBrain([path, '--json'], { ...options, write: line => output.push(line) });
  assert.deepEqual(result, direct);
  assert.deepEqual(JSON.parse(output[0]), direct);
  await assert.rejects(() => dispatchFinishedBrain([path, '--repair'], options), /Use /u);
  const plain = [];
  await cmdFinishedBrain(path, { ...options, write: line => plain.push(line) });
  assert.deepEqual(plain, ['Brain finished: yes.']);
  assert.deepEqual(readFileSync(path), before);
});

test('production daily reader uses the current manifest and exact native scheduler readback', async t => {
  const fixture = updateFixture(t);
  const evidence = healthy();
  evidence.bank = [{ state: 'connected', ok: true }];
  delete evidence.daily;
  fixture.options.finishedBrainReaders = readers(evidence);
  const before = fixture.events.length;
  const result = await readFinishedBrain(fixture.manifestPath, fixture.options);
  assert.ok(fixture.events.slice(before).includes('daily:read'), 'native schedule decision reached');
  assert.equal(result.finished, true);
  fixture.state().definition = { ...fixture.state().definition, native_definition_hash: 'changed' };
  const changed = await readFinishedBrain(fixture.manifestPath, fixture.options);
  assert.ok(changed.missing.some(row => row.code === 'daily_mismatch'));
  assert.equal(fixture.events.some(event => event === 'daily:install' || event.startsWith('daily:true')), false);
});

for (const mode of ['connected', 'unreadable']) test(`production bank reader: ${mode}`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'finished-bank-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'brain.manifest.json');
  writeFileSync(path, JSON.stringify({ brain: { domain: 'brain.example.invalid' }, corpora: { gmail: { enabled: true }, bank_feed: { enabled: true } } }));
  const evidence = healthy(); delete evidence.bank;
  const calls = [];
  const result = await readFinishedBrain(path, { finishedBrainReaders: readers(evidence), selfcheckOptions: {
    resolveKey: () => ['fixture', 'admin'].join('-'),
    request: async (url, init) => {
      calls.push(init.method);
      assert.match(url, /^https:\/\/brain\.example\.invalid\//u);
      return Response.json(mode === 'connected' ? { update_selfcheck: [
        { connection_ref: 'fixture', state: 'connected', opens: true, code: 'BANK_ACCESS_READABLE' },
      ] } : { message: 'private error sentinel' });
    },
  } });
  assert.deepEqual(calls, ['GET'], 'bank decision reached a read only');
  assert.equal(result.finished, mode === 'connected');
  assert.doesNotMatch(JSON.stringify(result), /private|sentinel/u);
});

for (const mode of ['working', 'broken', 'wrong_brain', 'disabled', 'scope_conflict', 'project_unapproved', 'project_approved', 'local_scope']) {
  test(`production Claude readback and MCP handshake: ${mode}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'finished-mcp-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'brain.manifest.json');
    const m = { ...manifest, client: { slug: 'fixture' }, brain: { domain: 'brain.example.invalid' } };
    writeFileSync(path, JSON.stringify(m));
    const descriptor = mcpRegistrationDescriptor(m, path, { baseUrl: 'https://brain.example.invalid' });
    const entry = structuredClone(descriptor); delete entry.name;
    if (mode === 'wrong_brain') entry.env.BRAIN_URL = 'https://other.example.invalid';
    const config = { mcpServers: { fixture: entry } };
    if (mode === 'disabled') config.projects = { [root]: { disabledMcpServers: ['fixture'] } };
    if (mode === 'scope_conflict') config.projects = { [root]: { mcpServers: { fixture: { ...entry, enabled: false } } } };
    if (mode === 'local_scope') {
      delete config.mcpServers;
      config.projects = { [root]: { mcpServers: { fixture: entry } } };
    }
    if (['project_unapproved', 'project_approved'].includes(mode)) {
      delete config.mcpServers;
      writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { fixture: entry } }));
      if (mode === 'project_approved') config.projects = { [root]: { enabledMcpjsonServers: ['fixture'] } };
    }
    const configPath = join(root, 'claude-config.json');
    writeFileSync(configPath, JSON.stringify(config));
    const before = readFileSync(configPath);
    const evidence = healthy(); delete evidence.claude;
    let handshakes = 0;
    const result = await readFinishedBrain(path, { finishedBrainReaders: readers(evidence), updateAgentOptions: {
      environment: { HOME: root, PATH: '', ADMIN_KEY: 'unused-test-sentinel' }, claudeConfigPath: configPath,
      spawn(command, args, options) {
        handshakes++;
        assert.equal(command, descriptor.command); assert.deepEqual(args, descriptor.args);
        assert.equal(options.env.ADMIN_KEY, undefined);
        const methods = options.input.trim().split('\n').map(line => JSON.parse(line).method);
        assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
        return { status: mode === 'broken' ? 1 : 0, stdout: [
          { jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'fixture', version: 'fixture' } } },
          { jsonrpc: '2.0', id: 2, result: { tools: ['brain_send_help_note', 'brain_think', 'brain_search', 'brain_calendar', 'brain_fetch',
            'brain_money_query', 'brain_money_overview', 'brain_money_guide', ...REPORT_TOOLS.map(tool => tool.name),
            'brain_remember', 'brain_health', 'brain_financial_map', 'brain_conversations', 'brain_save_conversation'].map(name => ({ name })) } },
        ].map(row => JSON.stringify(row)).join('\n') };
      },
    } });
    const working = ['working', 'project_approved', 'local_scope'].includes(mode);
    assert.equal(handshakes, working || mode === 'broken' ? 1 : 0, 'exact-registration decision reached before the runtime probe');
    assert.equal(result.finished, working);
    assert.deepEqual(readFileSync(configPath), before, 'readback never reconciles config');
    assert.doesNotMatch(JSON.stringify(result), /unused-test-sentinel|other\.example/u);
  });
}

test('finished CLI never opens the outer Wrangler credential session', async () => {
  let reached = 0, credentials = 0;
  await runCliCommandWithCredentialBoundary('finished', () => { reached++; }, {
    withWranglerSession: () => { credentials++; throw new Error('unexpected credential path'); },
  });
  assert.equal(reached, 1);
  assert.equal(credentials, 0);
});

for (const mode of ['loaded', 'unavailable', '502-once', '502-persistent', '403', 'query-failure']) test(`production bounded source inventory reader: ${mode}`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'finished-sources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'brain.manifest.json');
  writeFileSync(path, JSON.stringify({ ...manifest, brain: { domain: 'brain.example.invalid' } }));
  const evidence = healthy(); delete evidence.sources;
  let requests = 0, credentials = 0;
  const sleeps = [];
  const result = await readFinishedBrain(path, { afterUpdate: !['loaded', 'unavailable'].includes(mode),
    updateReadRetryOptions: { sleep: async ms => { sleeps.push(ms); } },
    finishedBrainReaders: readers(evidence), finishedBrainSourceOptions: {
    resolveAdminKey: () => { credentials++; return ['fixture', 'access'].join('-'); },
    fetchImpl: async (_url, init) => {
      requests++;
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { mode: 'bounded', limit: 5000 });
      if (mode === 'unavailable') return Response.json({ message: 'private-error-sentinel' }, { status: 401 });
      if (mode === '403') return new Response(null, { status: 403 });
      if (mode === 'query-failure') return new Response(null, { status: 503, headers: { 'X-Brain-Inventory-Failure': 'scan:query' } });
      if (mode === '502-persistent' || mode === '502-once' && requests === 1) return new Response(null, { status: 502 });
      return Response.json({ contract_version: 3, kind: 'source_inventory', complete: true,
        total: 1, returned: 1, truncated: false, cursor: null, as_of: at,
        snapshot: { id: `sha256:${'a'.repeat(64)}`, as_of: at, stable: true, total: 1 },
        recovery_plan_summary: {}, limitations: {}, sources: [{
          source_id: 'gmail', name: 'gmail', kind: 'gmail', registered: true, zone: null,
          connector: { kind: 'gmail', provider: 'google', provider_identity_status: 'supported' },
          configuration: { status: 'partial', missing_subfields: [] },
          storage: { physical_documents: 1, logical_documents: 1, chunks: 1, readable_documents: 1, unreadable_documents: 0 },
          readability: { status: 'complete' }, provenance: { status: 'complete', missing_subfields: [] },
          recovery_plan: { status: 'no_candidates', candidate_documents: 0 }, last_failure: null,
          freshness: { state: 'ok' }, receipt: { first_stored_ingest_at: at },
        }] });
    },
  } });
  const expectedDelays = mode === '502-persistent' ? [10000, 20000, 30000, 40000] : mode === '502-once' ? [10000] : [];
  assert.equal(requests, 1 + expectedDelays.length);
  assert.deepEqual(sleeps, expectedDelays);
  assert.equal(credentials, 1);
  assert.equal(result.finished, ['loaded', '502-once'].includes(mode), JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result), /private-error-sentinel/u);
});

for (const mode of ['502-once', 'unavailable-once', '502-persistent', '403', 'invalid-proof']) {
  test(`post-update source freshness recheck: ${mode}`, async () => {
    const sources = [{ name: 'gmail', kind: 'gmail', state: 'ok' }];
    let requests = 0;
    const recheck = readOwnerCheckupEvidence('fixture-manifest', 'https://brain.invalid', {
      resolveKey: () => 'synthetic', updateRetry: createUpdateReadRetry({ sleep: async () => {} }),
      request: async url => {
        assert.equal(new URL(url).pathname, '/api/admin/brain/freshness');
        assert.equal(new URL(url).searchParams.get('status_only'), '1');
        if (mode === '502-persistent' || mode === '502-once' && requests === 0) {
          requests++;
          return new Response(null, { status: 502 });
        }
        requests++;
        if (mode === '403') return new Response(null, { status: 403 });
        if (mode === 'invalid-proof') return Response.json({ sources: [{}] });
        if (mode === 'unavailable-once' && requests === 1) return Response.json({ sources: [], unavailable: true });
        return Response.json({ sources });
      },
    });
    if (mode.endsWith('-once')) assert.deepEqual((await recheck).sources, sources);
    else await assert.rejects(recheck, /Source status is unavailable/);
    assert.equal(requests, mode === '502-persistent' ? 5 : mode.endsWith('-once') ? 2 : 1);
  });
}

for (const mode of ['yes', 'no', 'unavailable']) test(`real Setup CLI JSON and exit status: ${mode}`, t => {
  const root = mkdtempSync(join(tmpdir(), 'finished-dispatch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'brain.manifest.json');
  writeFileSync(path, JSON.stringify(manifest));
  const before = readFileSync(path);
  const imports = ['cli-side-effect-tripwire', 'finished-brain-cli-preload'].flatMap(name =>
    ['--import', new URL(`./fixtures/${name}.mjs`, import.meta.url).href]);
  const child = spawnSync(process.execPath, [...imports,
    fileURLToPath(new URL('../brain.mjs', import.meta.url)), 'finished', path, '--json'], {
    encoding: 'utf8', timeout: 10000, cwd: root,
    env: cliTestEnvironment(root, { BRAIN_TEST_FINISHED_MODE: mode }),
  });
  assert.equal(child.status, mode === 'yes' ? 0 : 1, child.stderr);
  for (const key of ['daily', 'sources', 'bank', 'claude']) assert.match(child.stderr, new RegExp(`TEST_FINISHED_READ:${key}`));
  const result = JSON.parse(child.stdout);
  assert.equal(result.contract_version, 1);
  assert.equal(result.finished, mode === 'yes');
  assert.equal(result.missing.length, mode === 'yes' ? 0 : mode === 'no' ? 1 : 3);
  assert.doesNotMatch(child.stdout + child.stderr, /TEST_SIDE_EFFECT_BLOCKED|TEST_CREDENTIAL_HELPER_ATTEMPT|private-error-sentinel/u);
  assert.deepEqual(readFileSync(path), before);
});

test('unreadable manifest returns the closed JSON contract', async t => {
  const root = mkdtempSync(join(tmpdir(), 'finished-invalid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'brain.manifest.json');
  for (const data of ['null', '[]', '{', JSON.stringify({ corpora: { upload: { enabled: true, folders: [null] } } })]) {
    writeFileSync(path, data);
    const result = await readFinishedBrain(path, { finishedBrainReaders: readers(healthy()) });
    assert.deepEqual(result.missing.map(row => row.code), ['manifest_unavailable']);
  }
});

for (const contradicted of ['daily', 'claude']) test(`FINISHOK proven ${contradicted} mismatch survives an unrelated unavailable read`, async () => {
  const evidence = healthy(), reached = [];
  if (contradicted === 'daily') evidence.daily.schedule.installed = false;
  else evidence.claude.reachable = false;
  const result = await checkFinishedBrain({manifest, finishOptions: {sleep: async () => {}},
    readers: Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, async () => {
      reached.push(key);
      if (key === 'bank') throw new Error('synthetic unavailable read');
      return value;
    }]))});
  assert.equal(reached.length, 4, 'each independent evidence decision was reached');
  assert.equal(result.finish_state, 'mismatch');
});

test('update retains the same diagnostic gaps and ends Done after resuming daily and refreshing assistants', async t => {
  const fixture = updateFixture(t, { resume: true, acceptanceOptions: { healthyRetrieval: true } });
  const evidence = healthy(); evidence.daily.schedule.installed = false;
  const reached = [];
  fixture.options.finishedBrainReaders = Object.fromEntries(Object.entries(evidence).map(([key, value]) => [key, () => {
    reached.push(key);
    assert.equal(fixture.state().enabled, true);
    assert.ok(fixture.events.includes('assistants:refresh'));
    return value;
  }]));
  const logs = [];
  t.mock.method(console, 'log', (...parts) => logs.push(parts.join(' ')));
  await fixture.run();
  assert.equal(reached.length, 4, 'the update completion decision reached every reader');
  const diagnostic = await readFinishedBrain(fixture.manifestPath, {...fixture.options, afterUpdate: true});
  assert.ok(diagnostic.missing.some(row => row.code === 'daily_missing'));
  assert.match(logs.join('\n'), /^Done\./mu);
  assert.match(logs.join('\n'), /One check needs a review/u);
  assert.doesNotMatch(logs.join('\n'), /passed its checks/u);
  assert.equal(fixture.transaction(), null, 'an incomplete install does not re-pause a safe updated runtime');
});
