// test/bank-import-file.test.mjs
//
// A bank file on an owner's Windows PC, through the real command in Windows PowerShell 5.1.
// Every name and figure is invented.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cmdImportBank } from "../brain.mjs";
import { renderCliCommands } from "../operations/cli-guidance.mjs";
import { extract } from "../ingest/extract.mjs";
import { extract as extractAttachment } from "../worker/src/lib/gmail-shared/extract.mjs";

const BRAIN = fileURLToPath(new URL("../brain.mjs", import.meta.url));
const ROWS = ["Date,Description,Amount,Balance", "2026-07-01,Opening deposit,100.00,100.00", "2026-07-02,Paper,-12.40,87.60",
  "2026-07-03,Card takings,310.25,397.85", ""].join("\r\n");

function folder(t) {
  const path = mkdtempSync(join(tmpdir(), "Financial Brain "));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  writeFileSync(join(path, "brain.manifest.json"), JSON.stringify({ client: { slug: "sample" }, brain: { domain: "sample.example.invalid" } }));
  return path;
}
const quote = word => `'${word.replaceAll("'", "''")}'`;
const powershell = (cwd, script) => {
  writeFileSync(join(cwd, "line.ps1"), "\uFEFF" + script);
  return spawnSync(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(cwd, "line.ps1")],
    { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", HOME: cwd, USERPROFILE: cwd } });
};

test("a file that another program holds open says so, and loads once it is closed", { skip: process.platform !== "win32" }, t => {
  const cwd = folder(t), file = join(cwd, "sample bank.csv");
  writeFileSync(file, ROWS);
  const load = `& ${quote(process.execPath)} ${quote(BRAIN)} import bank ${quote(join(cwd, "brain.manifest.json"))} --file ${quote(file)} --dry-run; "exit $LASTEXITCODE"`;
  const run = powershell(cwd, `$held = [IO.File]::Open(${quote(file)}, 'Open', 'Read', 'None')\r\n${load}\r\n$held.Close()\r\n"closed"\r\n${load}`);
  const [held, closed] = run.stdout.split("closed");
  assert.ok(held.includes(`Nothing was loaded. Another program has this file open: ${file}`), run.stdout + run.stderr);
  assert.match(held, /Close it in the other program, then run the same line again\.[\s\S]*exit 1/u);
  assert.doesNotMatch(held, /unexpected error|installer|EBUSY/iu);
  assert.match(closed, /3 line\(s\) would land: 2 in 410\.25 USD, 1 out 12\.40 USD[\s\S]*dry run, nothing was sent[\s\S]*exit 0/u);
});

test("a file that a Windows program saved as Unicode text loads the same rows as the bank's own file", { skip: process.platform !== "win32" }, t => {
  const cwd = folder(t);
  writeFileSync(join(cwd, "plain.csv"), ROWS);
  const run = powershell(cwd, `$rows = [IO.File]::ReadAllText("$PWD\\plain.csv")
[IO.File]::WriteAllText("$PWD\\marker.csv", $rows, [Text.Encoding]::Unicode)
[IO.File]::WriteAllText("$PWD\\no marker.csv", $rows, (New-Object Text.UnicodeEncoding $false, $false))
[IO.File]::WriteAllText("$PWD\\high byte first.csv", $rows, [Text.Encoding]::BigEndianUnicode)
Get-Content plain.csv > "sent to a file.csv"
[IO.File]::WriteAllText("$PWD\\saved by Excel.txt", $rows.Replace(',', "\`t"), [Text.Encoding]::Unicode)
[IO.File]::WriteAllBytes("$PWD\\damaged.csv", [IO.File]::ReadAllBytes("$PWD\\marker.csv")[0..150])
foreach ($name in 'plain.csv', 'marker.csv', 'no marker.csv', 'high byte first.csv', 'sent to a file.csv', 'saved by Excel.txt', 'damaged.csv') {
  "== $name"
  & ${quote(process.execPath)} ${quote(BRAIN)} import bank ${quote(join(cwd, "brain.manifest.json"))} --file $name --format csv --account checking --account-kind checking --dry-run
  "exit $LASTEXITCODE"
}`);
  const [, ...parts] = run.stdout.split("== "), results = parts.map(part => part.split(/\r?\n/u));
  assert.equal(results.length, 7, run.stdout + run.stderr);
  // Everything but the file's own name: account, period, line counts, both sums, the balance and the exit code.
  const same = lines => lines.slice(1).filter(line => !line.includes("read ")).join("\n");
  const damaged = results.pop().join(" ");
  assert.match(same(results[0]), /checking[\s\S]*period 2026-07-01 to 2026-07-03[\s\S]*3 line\(s\) would land: 2 in 410\.25 USD, 1 out 12\.40 USD[\s\S]*exit 0/u);
  for (const lines of results) assert.equal(same(lines), same(results[0]), lines[0]);
  assert.match(damaged, /this file was not imported, because it was saved as "Unicode text" and part of it cannot be read\. Download it again at the bank[\s\S]*nothing in the ledger changed[\s\S]*exit 1/u);
});

function cli(cwd, args, status) {
  const run = spawnSync(process.execPath, [BRAIN, ...args], {
    cwd, encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", HOME: cwd, USERPROFILE: cwd, BRAIN_NO_WRANGLER_LOGIN: "1" },
  });
  assert.ifError(run.error);
  assert.equal(run.status, status, run.stdout + run.stderr);
  return run.stdout + run.stderr;
}

const preview = "brain import bank <settings file> --dry-run --file ";
for (const [label, args] of [
  ["help", ["--help"]],
  ["missing bank", ["import"]],
  ["missing settings", ["import", "bank"]],
  ["missing file", ["import", "bank", "brain.manifest.json", "--dry-run"]],
]) test("bank practice command in " + label + " puts --dry-run before the file", t => {
  const output = cli(folder(t), args, label === "help" ? 0 : 1);
  const lines = output.split(/\r?\n/u).filter(line => line.includes("import bank") && line.includes("--file <statement"));
  assert.equal(lines.length, 1, output);
  assert.ok(lines[0].includes(renderCliCommands(preview + "<statement.ofx|.qfx|.csv>")), lines[0]);
});

for (const [label, reader] of [["folder", extract], ["attachment", extractAttachment]]) {
  test(label + " guidance previews bank figures without claiming they loaded", async () => {
    const bytes = readFileSync(new URL("./fixtures/bank/checking-july.ofx", import.meta.url));
    const result = await reader(bytes, "checking-july.ofx");
    assert.ok(result.text?.length > 0);
    assert.match(result.note, /not in the ledger/u);
    assert.ok(renderCliCommands(result.note).includes(renderCliCommands(preview + "<this file>")), result.note);
    assert.match(result.note, /preview/i);
  });
}

test("a cut name still previews the file and the older order still works", t => {
  const cwd = folder(t);
  writeFileSync(join(cwd, "sample.csv"), ROWS);
  const file = ["--file", "sample.csv", "--entity", "shop", "--institution", "First"];
  // The words that reached the CLI before a sign in a name, then the older complete order.
  for (const words of [["--dry-run", ...file], [...file, "--dry-run"]]) {
    const output = cli(cwd, ["import", "bank", "brain.manifest.json", ...words], 0);
    assert.match(output, /3 line\(s\) would land/u);
    assert.match(output, /dry run, nothing was sent/u);
  }
});

test("two files in one line stop with a word, so that no file is left out unnoticed", t => {
  const cwd = folder(t);
  writeFileSync(join(cwd, "july.csv"), ROWS);
  writeFileSync(join(cwd, "august.csv"), ROWS.replaceAll("2026-07", "2026-08"));
  const output = cli(cwd, ["import", "bank", "brain.manifest.json", "--dry-run", "--file", "july.csv", "--file", "august.csv"], 1);
  assert.match(output, /Nothing was loaded\. --file stands twice in this line, and only the last one would count\./u);
  assert.match(output, /Load one file at a time: run the line once for each file\./u);
  assert.doesNotMatch(output, /would land/u);
});

test("a CSV file loads only under an account name, so two downloads of one account cannot become two accounts", async t => {
  const cwd = folder(t), file = join(cwd, "sample.csv"), sent = [];
  writeFileSync(file, ROWS);
  const receipt = { imported: true, entity_slug: "shop", accounts: 1, transactions: 3, unread_lines: 0, statements: 1, balance_snapshots: 1 };
  const options = { resolveAdminKey: () => "made-up", resolveBaseUrl: async () => "https://sample.example.invalid",
    fetchImpl: async (url, request) => {
      sent.push(JSON.parse(request.body));
      return new Response(JSON.stringify(receipt), { status: 200, headers: { "content-type": "application/json" } });
    } };
  const load = async flags => {
    const log = console.log;
    console.log = () => {};
    try {
      await cmdImportBank({ brain: { domain: "sample.example.invalid" } }, join(cwd, "brain.manifest.json"), { file, entity: "shop", ...flags }, options);
      return "done";
    } catch (error) { return error.message; } finally { console.log = log; }
  };
  assert.match(await load({}), /needs --account <name> for a CSV file[\s\S]*Nothing was loaded\./u);
  assert.equal(sent.length, 0, "a CSV without a name was sent");
  // The practice run still shows the file, and a named load goes out under that name.
  assert.equal(await load({ "dry-run": true }), "done");
  assert.equal(sent.length, 0);
  assert.equal(await load({ account: "checking" }), "done");
  assert.deepEqual(sent.map(body => body.envelope.accounts[0].accountKey), ["checking"]);
});
