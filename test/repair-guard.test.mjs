import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { enterRepair, leaveRepair, REPAIR_IN_FLIGHT_ENV } from "../operations/repair/guard.mjs";
import * as brain from "../brain.mjs";

const cli = fileURLToPath(new URL("../brain.mjs", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "repair-guard-"));
after(() => rmSync(home, { recursive: true, force: true }));
const manifest = "absent-fixture.json";
const cliCases = [
  ["forget", manifest], ["ingest", manifest, "--apply-removals", "fixture"],
  ["rollback", manifest, "fixture"], ["doctor", manifest, "--rollback"],
  ["doctor", manifest, "--repair-checksum"], ["update", manifest, "--force"],
  ["update", manifest, "--adopt-cloudflare-profile"], ["secrets", manifest],
  ["connect", "google", manifest], ["disconnect", "google", manifest],
  ["grant", manifest], ["grants", manifest], ["zone", manifest], ["invite", manifest],
  ["devices", manifest], ["token", manifest], ["bank", manifest], ["bank-provider", manifest],
  ["ledger", manifest], ["quickbooks", manifest], ["quickbooks-run", manifest],
  ["custom-api", manifest], ["import", "bank", manifest], ["support", "--clear"], ["clean", manifest],
];
const directCases = {
  cmdApplyIngestRemovals: [], cmdRollback: [], cmdDoctorRepair: [manifest, { action: "rollback" }],
  cmdRepairChecksum: [], cmdUpdate: [manifest, { forceQueuedUpdate: true }],
  adoptCloudflareAuthProfile: [], cmdSecrets: [], cmdConnect: [], cmdDisconnect: [],
  cmdDisconnectImap: [], cmdDisconnectAnthropic: [], cmdDisconnectImessage: [],
  cmdDisconnectWhatsapp: [], cmdDisconnectZoom: [], cmdDisconnectQuickBooksDesktop: [],
  cmdDisconnectProvider: [], cmdConnectBank: [], cmdBankProvider: [], cmdBankStatus: [],
  cmdConnectAnthropic: [], cmdConnectCustomApi: [], cmdConnectImap: [], cmdConnectImessage: [],
  cmdConnectProvider: [], cmdConnectQuickBooksDesktop: [], cmdConnectWhatsapp: [], cmdConnectZoom: [],
  cmdQuickBooks: [], cmdQuickBooksRun: [], cmdLedger: [], cmdCustomApi: [], cmdImportBank: [],
  cmdIngestQuickBooksDesktop: [], cmdReconcileQuickBooks: [], cmdReconcileTaxQuickBooks: [],
  cmdClean: [], refreshDailyBankFeed: [], cmdRollbackInteractive: [],
};

function runCli(args) {
  const env = Object.fromEntries(["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "TMPDIR", REPAIR_IN_FLIGHT_ENV]
    .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  return spawnSync(process.execPath, [cli, ...args], {
    env: { ...env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, BRAIN_NO_WRANGLER_LOGIN: "1" },
    cwd: home, encoding: "utf8", timeout: 20_000,
  });
}

test("the shipped empty registry checks and reads history without writing", () => {
  writeFileSync(join(home, "manifest.json"), "{}");
  const check = runCli(["repair", "manifest.json", "--json"]);
  assert.equal(check.status, 0);
  assert.deepEqual(JSON.parse(check.stdout), { exit_code: 0, rows: [] });
  const history = runCli(["repair", "manifest.json", "--history", "--json"]);
  assert.equal(history.status, 0);
  assert.deepEqual(JSON.parse(history.stdout), { exit_code: 0, records: [] });
  const unknown = runCli(["repair", "manifest.json", "--apply", "synthetic", "--approve", "bogus"]);
  assert.equal(unknown.status, 3);
  assert.deepEqual(readdirSync(home), ["manifest.json"]);
});

test("the shipped action table contains no guarded entry", () => {
  const source = readFileSync(cli, "utf8");
  const table = source.match(/const REPAIR_ACTIONS = Object\.freeze\(([^;]+)\);/);
  assert.ok(table, "repair action table was found");
  const guardedFunctions = [...Object.keys(directCases), "cmdForget", "cmdGrant", "cmdGrants", "cmdZone",
    "cmdInvite", "cmdDevices", "cmdToken", "cmdSupport", "cmdImport"];
  for (const name of guardedFunctions) assert.doesNotMatch(table[1], new RegExp(`\\b${name}\\b`));
});

for (const args of cliCases) {
  test(`child CLI blocks ${args.filter((arg) => arg !== manifest).join(" ")} before credential work`, () => {
    enterRepair("fixture");
    try {
      const child = runCli(args);
      assert.equal(child.status, 1);
      assert.match(child.stdout, /^REPAIR_FORBIDDEN_PATH: /);
      assert.equal(child.stderr, "");
    } finally {
      leaveRepair();
    }
  });
}

test("direct guarded functions refuse before using even their argument values", async () => {
  enterRepair("fixture");
  try {
    let guideWrites = 0;
    await assert.rejects(brain.cmdLedger(["guide"], { write() { guideWrites++; } }), { code: "REPAIR_FORBIDDEN_PATH" });
    assert.equal(guideWrites, 0);
    for (const [name, args] of Object.entries(directCases)) {
      await assert.rejects(async () => brain[name](...args), { code: "REPAIR_FORBIDDEN_PATH" }, name);
    }
  } finally {
    leaveRepair();
  }
});

test("repair modules depend only on their own modules and node:crypto", () => {
  const root = new URL("../operations/repair/", import.meta.url);
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (file.isDirectory()) continue;
    const source = readFileSync(`${file.parentPath}/${file.name}`, "utf8");
    assert.doesNotMatch(source, /\b(?:require|import)\s*\(/, file.name);
    for (const [, specifier] of source.matchAll(/(?:\bfrom\s*|\bimport\s*)["']([^"']+)["']/g)) {
      const parent = pathToFileURL(join(file.parentPath, file.name));
      assert(specifier === "node:crypto" ||
        specifier.startsWith(".") && new URL(specifier, parent).href.startsWith(root.href), specifier);
    }
  }
});
