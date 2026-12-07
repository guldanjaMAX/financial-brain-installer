import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderCliCommands, reportWindowsPublicUpdateComplete } from "../brain.mjs";
import { readCurrentUserProcessList } from "../operations/answer-route-proof.mjs";
import { activateWindowsCurrentLaunchers } from "../operations/windows-current-launchers.mjs";
import { exitDisposition, runTestCommands, TEST_COMMANDS } from "../scripts/run-test-chain.mjs";
import { encryptAccessReference } from "../worker/src/lib/bank-feed.js";
import { assignPlaidAccountEntity, plaidPublicAccountRef } from "../worker/src/lib/plaid-account-entities.js";
import { syncPlaidItem } from "../worker/src/lib/plaid-bank-feed.js";
import { overviewMoney } from "../worker/src/lib/money-overview.js";
import { queryMoney } from "../worker/src/lib/money-query.js";
import { assignedMoneyFeedSql } from "../worker/src/lib/money-feed-assignment.js";
import { createProductFixture, seedOwnedEntity } from "../worker/test/product-contract-fixture.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";
import { sourceModuleHarness } from "./helpers/source-module-harness.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CHECK_FILE = "test/lesson-checks.test.mjs";
const PACKAGE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
const VERSION = PACKAGE.version;
const NOW = "2026-12-01T12:00:00.000Z";
const source = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test.beforeEach(t => {
  let unexpectedFetches = 0;
  t.mock.method(globalThis, "fetch", async () => {
    unexpectedFetches++;
    throw new Error("endpoint contact forbidden in lesson checks");
  });
  t.after(() => assert.equal(unexpectedFetches, 0, "every request stayed inside its injected boundary"));
});

function scratch(t, label) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `lesson-${label}-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function childEnvironment(home) {
  return { HOME: home, USERPROFILE: home, BRAIN_NO_WRANGLER_LOGIN: "1",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
}

// Every canary must alter a real, reached decision. An unrelated exception or
// an unchanged replacement cannot masquerade as a working regression check.
function changed(text, before, after) {
  assert.equal(text.split(before).length - 1, 1, "the mutation target exists exactly once");
  return text.replace(before, after);
}
function detects(run, message) {
  assert.throws(run, error => error.code === "ERR_ASSERTION" && error.message.includes(message));
}

function assertFailedGate(result, disposition) {
  assert.ok(result.attempted > 0, "the gate reached a child decision");
  assert.equal(result.ok, false, "a failing child must fail the gate");
  assert.ok(result.failures.length > 0, "the gate retained the failing decision");
  assert.notEqual(disposition.code, 0, "a failing gate must return a nonzero exit status");
}

function assertUpdateLines(lines, { desktop = false } = {}) {
  const done = `Done. Your Brain is now on version ${VERSION} and passed its checks.`;
  assert.equal(lines.filter(line => line === done).length, 1, "verified update needs exactly one closing Done line");
  const restart = desktop ? "Please close Claude fully and open it again."
    : "One last step: quit Claude Code (and Codex, if you use it) and open it again, so it connects to the updated Brain.";
  assert.equal(lines.filter(line => line === restart).length, 1, "verified update needs exactly one restart line");
  assert.ok(lines.indexOf(restart) > lines.indexOf(done), "restart follows closing Done");
  if (!desktop) {
    assert.equal(lines[lines.indexOf(restart) + 1], renderCliCommands("In Claude Code type /exit, then claude --continue."),
      "the restart block includes its command line");
    assert.equal(lines[lines.indexOf(restart) + 2], "Then ask: check my Brain.", "the restart block includes its final check");
  }
}

const LAUNCHERS = {
  "brain.cmd": '@echo off\r\nset "dp0=%~dp0"\r\nnode "%dp0%\\node_modules\\brain-installer\\brain.mjs" %*\r\n',
  "brain.ps1": '& node "$PSScriptRoot/node_modules/brain-installer/brain.mjs" @args\nexit $LASTEXITCODE\n',
  brain: '#!/bin/sh\nexec node "$(dirname "$0")/node_modules/brain-installer/brain.mjs" "$@"\n',
};
function windowsFixture(t) {
  const localAppData = scratch(t, "Windows profile with spaces");
  const base = join(localAppData, "FinancialBrain");
  function install(folder, version) {
    const root = join(localAppData, folder, "node_modules", "brain-installer");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "brain-installer", version, bin: { brain: "./brain.mjs" } }));
    const script = join(root, "brain.mjs");
    writeFileSync(script, `console.log(${JSON.stringify(version)});\n`);
    return script;
  }
  const prior = install("FinancialBrain", "0.4.28"); // Recorded first-install layout, not the current release.
  const scriptPath = install(`FinancialBrain-v${VERSION}`, VERSION);
  for (const [name, text] of Object.entries(LAUNCHERS)) writeFileSync(join(base, name), text);
  return { base, prior, scriptPath, localAppData, version: VERSION, platform: "win32" };
}
function assertVersionedLaunchers(f) {
  for (const name of Object.keys(LAUNCHERS)) {
    assert.ok(readFileSync(join(f.base, name), "utf8").includes(`FinancialBrain-v${VERSION}`),
      "Windows must select the verified versioned folder while the first install is older");
  }
}

function assertPlaidIdentities(ledger, assignment, expectedProviderId, expectedPublicRef) {
  assert.match(assignment.account_ref, /^acct_[0-9a-f]{32}$/u, "Plaid public references use the production shape");
  assert.equal(assignment.account_ref, expectedPublicRef, "the real discovery path computed the public reference");
  assert.equal(assignment.provider_account_id, expectedProviderId, "the real discovery path retained the provider ID");
  assert.equal(ledger.external_ref, assignment.provider_account_id, "ordinary Plaid promotion stores the provider ID");
  assert.notEqual(ledger.external_ref, assignment.account_ref, "the fixture must distinguish provider IDs from public references");
  assert.equal(ledger.source_feed, `bank-feed:${assignment.item_ref}`, "the ledger also binds the provider Item");
}

function assertPowerShellInput(call) {
  assert.ok(call, "the PowerShell invocation was reached");
  assert.deepEqual(Array.from(call.args).slice(-2), ["-Command", "-"], "the real stdin command mode was selected");
  assert.ok(call.options.input.length > 0, "PowerShell received a nonempty program");
  assert.doesNotMatch(call.options.input, /[\r\n]/u, "PowerShell stdin statements form one complete line");
  assert.equal(call.options.input.match(/\[Console\]::Out\.Write\(\$found\)/gu)?.length, 1,
    "PowerShell stdin retains the final confirmation write");
}

function stdinPrograms(directory) {
  return readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap(entry => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? stdinPrograms(path)
      : /\.(?:mjs|js)$/u.test(path) ? [{ path, text: source(path) }] : [];
  });
}
function assertStdinCoverage(programs) {
  const sites = programs.filter(file => /["']-Command["']\s*,\s*["']-["']/iu.test(file.text)).map(file => file.path);
  assert.deepEqual(sites.sort(), ["operations/answer-route-proof.mjs"],
    "every product PowerShell stdin call site needs an exercised check");
}

const checks = [
  {
    lesson: "guard-checks-must-exit", id: "gates-return-failure",
    async run(t) {
      const root = scratch(t, "gate");
      mkdirSync(join(root, "test"));
      for (const [name, code] of [["pass", 0], ["fail", 23], ["after", 0]]) {
        writeFileSync(join(root, "test", `${name}.mjs`),
          `console.log(${JSON.stringify(`DECISION ${name}`)}); process.exitCode=${code};\n`);
      }
      for (const continueOnFailure of [false, true]) {
        const children = [];
        const result = runTestCommands({
          commands: ["node test/pass.mjs", "node test/fail.mjs", "node test/after.mjs"],
          cwd: root, continueOnFailure, stdio: "pipe", logger: { error() {} },
          env: childEnvironment(root),
          spawnSyncImpl(command, args, options) {
            const child = spawnSync(command, args, options);
            children.push(child);
            return child;
          },
        });
        assert.equal(result.attempted, continueOnFailure ? 3 : 2);
        assert.match(String(children[1].stdout), /DECISION fail/u, "the actual failing child executed");
        assert.equal(children[1].status, 23);
        assertFailedGate(result, exitDisposition(result, { continueOnFailure }));
        assert.equal(exitDisposition(result, { continueOnFailure }).code, continueOnFailure ? 1 : 23);
        // Positive control for the recorded print-STOP-and-return-zero bug.
        detects(() => assertFailedGate(result, { code: 0, signal: null }), "nonzero exit status");
        detects(() => assertFailedGate({ ...result, ok: true }, { code: 0 }), "must fail the gate");
        if (continueOnFailure) {
          const path = "scripts/run-test-chain.mjs";
          const broken = changed(source(path), "return Object.freeze({ code: 1, signal: null });",
            "return Object.freeze({ code: 0, signal: null });");
          const harness = await sourceModuleHarness(new URL(`../${path}`, import.meta.url), { source: broken });
          const mutant = harness({}, "exitDisposition").result;
          detects(() => assertFailedGate(result, mutant(result, { continueOnFailure })), "nonzero exit status");
        }
      }
      const green = runTestCommands({ commands: ["node test/pass.mjs"], cwd: root, stdio: "pipe",
        env: childEnvironment(root) });
      assert.equal(green.attempted, 1);
      assert.equal(green.ok, true);
      assert.equal(exitDisposition(green).code, 0);
    },
  },
  {
    lesson: "update-closing-line-regression", id: "update-completion-lines",
    async run(t) {
      const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
      const output = [];
      t.mock.method(console, "log", (...parts) => output.push(parts.join(" ")));
      f.options.reportUpdateGuidance = line => output.push(line);
      await f.run();
      assert.ok(f.events.includes("acceptance"), "the actual update reached acceptance");
      assert.equal(f.recordedVersion(), VERSION);
      assert.equal(f.reports.at(-1).passed, true);
      const lines = output.join("\n").split(/\r?\n/u);
      assertUpdateLines(lines);
      for (const [fragment, message] of [["Done.", "closing Done"], ["One last step:", "restart line"],
        ["In Claude Code type", "command line"], ["Then ask:", "final check"]]) {
        const broken = lines.filter(line => !line.startsWith(fragment));
        assert.ok(broken.length < lines.length, "each canary removed an observed real update line");
        detects(() => assertUpdateLines(broken), message);
      }
      const desktop = [];
      reportWindowsPublicUpdateComplete(VERSION, line => desktop.push(line));
      assertUpdateLines(desktop, { desktop: true });
      detects(() => assertUpdateLines(desktop.slice(0, 1), { desktop: true }), "restart line");
      detects(() => assertUpdateLines([...desktop, desktop[0]], { desktop: true }), "closing Done");
    },
  },
  {
    lesson: "windows-update-versioned-folders", id: "windows-versioned-runtime",
    async run(t) {
      const f = windowsFixture(t);
      activateWindowsCurrentLaunchers(f);
      assertVersionedLaunchers(f);
      assert.equal(readFileSync(f.prior, "utf8"), 'console.log("0.4.28");\n', "the first-installed package is preserved");
      const before = Object.keys(LAUNCHERS).map(name => readFileSync(join(f.base, name)));
      // A folder label alone cannot prove the package's own version.
      const packagePath = join(dirname(f.scriptPath), "package.json");
      const pkg = JSON.parse(readFileSync(packagePath));
      writeFileSync(packagePath, JSON.stringify({ ...pkg, version: "0.4.28" }));
      assert.throws(() => activateWindowsCurrentLaunchers(f), /package identity/u);
      assert.deepEqual(Object.keys(LAUNCHERS).map(name => readFileSync(join(f.base, name))), before);

      // Execute the real module with a regression that ignores versioned folders.
      const path = "operations/windows-current-launchers.mjs";
      const broken = changed(source(path), '!/^FinancialBrain-v\\d+\\.\\d+\\.\\d+$/iu.test(candidateName)',
        '!/^FinancialBrain$/iu.test(candidateName)');
      const harness = await sourceModuleHarness(new URL(`../${path}`, import.meta.url), { source: broken });
      const mutant = harness({}, "activateWindowsCurrentLaunchers").result;
      const control = windowsFixture(t);
      mutant(control);
      assert.ok(existsSync(control.scriptPath), "the canary has an actual candidate package");
      detects(() => assertVersionedLaunchers(control), "verified versioned folder");
    },
  },
  {
    lesson: "money-account-ref-mismatch", id: "plaid-production-identities",
    async run(t) {
      const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: "plaid", BANK_FEED_ENV: "production",
        BRAIN_TIMEZONE: "Etc/UTC", BANK_FEED_CLIENT_ID: "fixture-client", BANK_FEED_SECRET: "fixture-secret",
        BANK_FEED_WRAPPING_KEY_V2: ["v2.", "A".repeat(43)].join("") } });
      t.after(() => f.close());
      const opaque = label => createHash("sha256").update(label).digest("base64url").slice(0, 37);
      const item = opaque("lesson Item");
      const accountId = opaque("lesson account");
      const encrypted = await encryptAccessReference(f.env, "fixture-access-reference");
      f.raw(`INSERT INTO bank_feed_items(tenant_id,item_ref,access_ciphertext,access_iv,key_version,environment,connected_at)
        VALUES ('primary',?,?,?,?, 'production',?)`, item, encrypted.ciphertext, encrypted.iv, encrypted.keyVersion, NOW);
      seedOwnedEntity(f, "owner-business", "Synthetic business");
      const calls = [];
      const fetchImpl = async url => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === "/accounts/get") return Response.json({ accounts: [{ account_id: accountId, name: "Checking", mask: "1234",
          type: "depository", subtype: "checking", balances: { current: "100.00", iso_currency_code: "USD" } }] });
        assert.equal(path, "/transactions/sync", "only the injected provider boundary is used");
        return Response.json({ added: [{ transaction_id: opaque("lesson transaction"), account_id: accountId, amount: "10.00",
          iso_currency_code: "USD", date: NOW.slice(0, 10), pending: false, name: "Synthetic purchase" }],
        modified: [], removed: [], next_cursor: "fixture-cursor", has_more: false, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" });
      };
      const sync = () => syncPlaidItem(f.env, item, { fetchImpl, now: NOW });
      assert.equal((await sync()).status, "assignment_required", "real discovery and its assignment guard were reached");
      const assignment = f.first("SELECT * FROM plaid_account_entity_assignments WHERE item_ref=?", item);
      await assignPlaidAccountEntity(f.env, { request_id: "lesson-assignment", account_ref: assignment.account_ref,
        entity_slug: "owner-business" }, { now: NOW });
      await sync();
      assert.equal((await sync()).ok, true, "the actual Plaid promotion committed");
      assert.ok(calls.includes("/accounts/get") && calls.includes("/transactions/sync"));
      const ledger = f.first("SELECT * FROM fin_accounts WHERE source_feed=?", `bank-feed:${item}`);
      assertPlaidIdentities(ledger, assignment, accountId, await plaidPublicAccountRef("primary", item, accountId));
      const options = { now: () => Date.parse(NOW) };
      const overview = await overviewMoney(f.env, options);
      assert.equal(overview.accounts.length, 1, "the real reader saw the promoted account");
      assert.equal(overview.accounts[0].connected, true, "the reader joins the production provider ID");
      const result = await queryMoney(f.env, { sql: "SELECT SUM(amount_minor) AS figure FROM txn WHERE posted_on='2026-12-01'",
        from: "2026-12-01", through: "2026-12-01" }, options);
      assert.equal(result.rows[0].figure, 1000, "real promoted postings supply the exact figure");
      assert.doesNotMatch(result.confidence_text, /not connected|discovered feed accounts/u);
      const path = "worker/src/lib/money-feed-assignment.js";
      const sql = reference => f.first(`SELECT COUNT(*) AS n FROM fin_accounts a JOIN bank_feed_items b
        ON ${reference("production")}`).n;
      assert.equal(sql(assignedMoneyFeedSql), 1, "the actual connection predicate joins the promoted provider ID");
      const broken = changed(source(path), " OR ${assignment}.provider_account_id=a.external_ref", "");
      const harness = await sourceModuleHarness(new URL(`../${path}`, import.meta.url), { source: broken });
      const mutant = harness({}, "assignedMoneyFeedSql").result;
      assert.equal(sql(mutant), 0, "the public-reference-only regression actually ran against the promoted account");
      detects(() => assert.equal(sql(mutant), 1, "the reader must accept the production provider ID"),
        "production provider ID");
      // The old unrealistic fixture cannot satisfy this check, even if a
      // public-reference-only reader would accept it.
      detects(() => assertPlaidIdentities({ ...ledger, external_ref: assignment.account_ref }, assignment, accountId,
        assignment.account_ref), "promotion stores the provider ID");
    },
  },
  {
    lesson: "powershell-stdin-single-line", id: "powershell-stdin",
    async run() {
      const calls = [];
      const query = fn => fn({ platform: "win32", environment: { SystemRoot: "C:\\Windows" },
        run(command, args, options) { calls.push({ command, args, options }); return { status: 0, stdout: "0" }; } });
      assert.deepEqual(query(readCurrentUserProcessList), []);
      assert.equal(calls.length, 1, "the native process-query decision was reached");
      assertPowerShellInput(calls[0]);
      const path = "operations/answer-route-proof.mjs";
      const original = source(path);
      const marker = '    ].join("; ");';
      const broken = changed(original, marker, '    ].join("\\n");');
      const harness = await sourceModuleHarness(new URL(`../${path}`, import.meta.url), { source: broken });
      query(harness({}, "readCurrentUserProcessList").result);
      assert.equal(calls.length, 2, "the multiline canary also reached stdin dispatch");
      detects(() => assertPowerShellInput(calls[1]), "one complete line");
      detects(() => assertPowerShellInput({ ...calls[0], options: { ...calls[0].options,
        input: calls[0].options.input.replace("[Console]::Out.Write($found)", "") } }), "final confirmation");
      const programs = PACKAGE.files.flatMap(path => path.endsWith("/") ? stdinPrograms(path.slice(0, -1))
        : /\.(?:mjs|js)$/u.test(path) ? [{ path, text: source(path) }] : []);
      assertStdinCoverage(programs);
      detects(() => assertStdinCoverage(programs.concat({ path: "operations/uncovered.mjs",
        text: 'run("powershell", ["-Command", "-"], {input: program});' })), "needs an exercised check");
    },
  },
];

function assertCodeLessonCoverage(markdown, definitions = checks, commands = TEST_COMMANDS) {
  const rows = markdown.split(/\r?\n/u).filter(line => line.startsWith("|"))
    .map(line => line.split("|").slice(1, -1).map(cell => cell.trim().replaceAll("`", "")))
    .filter(cells => cells[1] === "code");
  assert.ok(rows.length > 0, "the lesson index contains code lessons");
  const seen = new Set();
  for (const [lesson, , file, id] of rows) {
    assert.ok(!seen.has(lesson), "each code lesson has one unambiguous mapping");
    seen.add(lesson);
    assert.equal(file, CHECK_FILE, "each code lesson names its checked-in check file");
    const check = definitions.find(check => check.lesson === lesson && check.id === id);
    assert.equal(typeof check?.run, "function", "each code lesson has an executable registered check");
    assert.ok(commands.some(command => command.split(/\s+/u).includes(file)), "each code lesson runs under npm test");
  }
  for (const check of definitions) assert.ok(seen.has(check.lesson), "each enforced lesson remains documented");
  return rows.length;
}

for (const check of checks) test(check.id, check.run);

test("code lessons have executable checks in the repo test run", () => {
  const path = join(ROOT, "LESSON-CHECKS.md");
  assert.ok(existsSync(path), "the lesson index exists");
  const markdown = readFileSync(path, "utf8");
  assert.equal(assertCodeLessonCoverage(markdown), checks.length);
  detects(() => assertCodeLessonCoverage(`${markdown}\n| uncovered | code | ${CHECK_FILE} | absent-check |\n`), "executable registered check");
  detects(() => assertCodeLessonCoverage(markdown, checks.slice(1)), "executable registered check");
  detects(() => assertCodeLessonCoverage(markdown, checks, []), "runs under npm test");
  detects(() => assertCodeLessonCoverage(markdown.replace(CHECK_FILE, "test/missing.test.mjs")), "checked-in check file");
  detects(() => assertCodeLessonCoverage(markdown.replace("| code |", "| note |")), "remains documented");
});
