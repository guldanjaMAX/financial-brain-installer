import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { expectedWindowsNodeLauncherBytes } from "../operations/update-preview.mjs";
import { activateWindowsCurrentLaunchers, oldLauncherProblem, planWindowsCurrentLaunchers, windowsBrainCmd } from "../operations/windows-current-launchers.mjs";

const cases = {
  "brain.cmd": '@echo off\r\nset "dp0=%~dp0"\r\nnode "%dp0%\\node_modules\\brain-installer\\brain.mjs" %*\r\n',
  "brain.ps1": '& node "$PSScriptRoot/node_modules/brain-installer/brain.mjs" @args\nexit $LASTEXITCODE\n',
  brain: '#!/bin/sh\nexec node "$(dirname "$0")/node_modules/brain-installer/brain.mjs" "$@"\n',
};

function fixture(t, profile = "brain tools ") {
  const localAppData = mkdtempSync(join(tmpdir(), profile));
  t.after(() => rmSync(localAppData, { recursive: true, force: true }));
  const prefix = join(localAppData, "FinancialBrain");
  function install(folder, version) {
    const root = join(localAppData, folder, "node_modules", "brain-installer");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "brain-installer", version, bin: { brain: "./brain.mjs" },
    }));
    const scriptPath = join(root, "brain.mjs");
    writeFileSync(scriptPath, `console.log(JSON.stringify({
      version: ${JSON.stringify(version)}, cli: process.argv[1], args: process.argv.slice(2)
    }));`);
    return scriptPath;
  }
  const prior = install("FinancialBrain", "0.4.28");
  const scriptPath = install("FinancialBrain-v0.4.33", "0.4.33");
  for (const [name, bytes] of Object.entries(cases)) writeFileSync(join(prefix, name), bytes);
  return { prefix, prior, scriptPath, localAppData, version: "0.4.33" };
}

test("Windows launcher preflight leaves the old shims callable and activation checks them again", t => {
  const paths = { ...fixture(t), platform: "win32" };
  assert.equal(planWindowsCurrentLaunchers(paths).length, 3);
  for (const [name, bytes] of Object.entries(cases)) assert.equal(readFileSync(join(paths.prefix, name), "utf8"), bytes);
  const cmd = join(paths.prefix, "brain.cmd");
  writeFileSync(cmd, "@echo off\r\nrem different entrypoint\r\n");
  assert.throws(() => planWindowsCurrentLaunchers(paths), /not a recognized npm entrypoint/);
  assert.throws(() => activateWindowsCurrentLaunchers(paths), /not a recognized npm entrypoint/);
  for (const name of ["brain", "brain.ps1"]) assert.equal(readFileSync(join(paths.prefix, name), "utf8"), cases[name]);
  const setup = join(paths.localAppData, "Financial Brain Setup", "node_modules", "brain-installer", "brain.mjs");
  assert.deepEqual(planWindowsCurrentLaunchers({ ...paths, scriptPath: setup }), []);
});

test("the Windows PATH launchers switch to the verified runtime and retain the prior package", async t => {
  const paths = fixture(t);
  activateWindowsCurrentLaunchers({ ...paths, platform: "win32" });
  for (const name of Object.keys(cases)) {
    assert.match(readFileSync(join(paths.prefix, name), "utf8"), /FinancialBrain-v0\.4\.33/);
  }
  assert.ok(existsSync(paths.prior));
  assert.match(readFileSync(paths.prior, "utf8"), /0\.4\.28/);
  activateWindowsCurrentLaunchers({ ...paths, platform: "win32" });
  if (process.platform === "win32") {
    const { SystemRoot, ComSpec } = process.env;
    const env = { SystemRoot, ComSpec, PATHEXT: ".CMD;.EXE",
      PATH: `${paths.prefix};${dirname(process.execPath)}` };
    for (const args of ["--version", 'daily on "test manifest.json"', 'mcp-config "test manifest.json"']) {
      const run = spawnSync(ComSpec, ["/d", "/c", `brain ${args}`], { env, encoding: "utf8",
        windowsVerbatimArguments: true });
      assert.equal(run.status, 0, run.stderr);
      const invoked = JSON.parse(run.stdout);
      assert.equal(invoked.version, "0.4.33");
      assert.equal(invoked.cli, paths.scriptPath);
      assert.deepEqual(invoked.args, args === "--version" ? [args] :
        [...args.split(' "')[0].split(" "), "test manifest.json"]);
    }
    const powershell = join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const run = spawnSync(powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(paths.prefix, "brain.ps1"), "--version"],
      { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).version, "0.4.33");
  }
  const rollback = spawnSync(process.execPath, [paths.prior, "--version"], {
    env: {}, encoding: "utf8",
  });
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(JSON.parse(rollback.stdout).version, "0.4.28");
});

test("Mac and a version-mismatched Windows runtime leave the launchers unchanged", async t => {
  const paths = fixture(t);
  activateWindowsCurrentLaunchers({ ...paths, platform: "darwin" });
  assert.equal(readFileSync(join(paths.prefix, "brain.cmd"), "utf8"), cases["brain.cmd"]);
  assert.throws(() => activateWindowsCurrentLaunchers({
    ...paths, platform: "win32", version: "0.4.32",
  }), /version/i);
  assert.equal(readFileSync(join(paths.prefix, "brain.cmd"), "utf8"), cases["brain.cmd"]);
  const packagePath = join(dirname(paths.scriptPath), "package.json");
  const metadata = JSON.parse(readFileSync(packagePath, "utf8"));
  writeFileSync(packagePath, JSON.stringify({ ...metadata, version: "0.4.32" }));
  assert.throws(() => activateWindowsCurrentLaunchers({
    ...paths, platform: "win32",
  }), /package identity/i);
  assert.equal(readFileSync(join(paths.prefix, "brain.cmd"), "utf8"), cases["brain.cmd"]);
});

/** The tools of an update beside an installed Brain, every brain.cmd as npm writes it. */
function npmFixture(t, profile) {
  const paths = { ...fixture(t, profile), platform: "win32" };
  const npm = expectedWindowsNodeLauncherBytes({ launcherDirectory: ".",
    payloadTarget: "node_modules/brain-installer/brain.mjs", targetBytes: Buffer.from("#!/usr/bin/env node\n") }).cmd;
  const helper = fileURLToPath(new URL("../operations/windows-command-line.mjs", import.meta.url));
  mkdirSync(join(dirname(paths.scriptPath), "operations"));
  if (existsSync(helper)) copyFileSync(helper, join(dirname(paths.scriptPath), "operations", "windows-command-line.mjs"));
  // Stands in for brain.mjs: it only writes down the words it received.
  writeFileSync(paths.scriptPath, `import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(join(paths.localAppData, "started.txt"))}, JSON.stringify(process.argv.slice(2)) + "\\n");
    process.exitCode = 7;`);
  paths.launchers = [join(paths.prefix, "brain.cmd"), join(paths.localAppData, "FinancialBrain-v0.4.33", "brain.cmd")];
  for (const path of paths.launchers) writeFileSync(path, npm);
  return paths;
}

/** Run brain.cmd once per list of words in Windows PowerShell 5.1. */
function powershell(paths, launcher, calls) {
  const { SystemRoot, ComSpec, TEMP } = process.env, script = join(paths.localAppData, "lines.ps1");
  const started = join(paths.localAppData, "started.txt"), quote = word => `'${word.replaceAll("'", "''")}'`;
  writeFileSync(script, "\ufeff" + calls.map(words => `& ${[launcher, ...words].map(quote).join(" ")}\r\n` +
    `[IO.File]::AppendAllText(${quote(started)}, "exit $LASTEXITCODE\`n")`).join("\r\n"));
  const run = spawnSync(join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { cwd: paths.localAppData, encoding: "utf8",
      env: { SystemRoot, ComSpec, TEMP, OS: "Windows_NT", PATHEXT: ".COM;.EXE;.BAT;.CMD",
        PATH: `${dirname(process.execPath)};${join(SystemRoot, "System32")}` } });
  return { stderr: run.stderr, answers: readFileSync(started, "utf8").trim().split("\n") };
}

test("after an update a practice load from PowerShell keeps every word, whatever sign a name holds", {
  skip: process.platform !== "win32",
}, t => {
  const paths = npmFixture(t);
  activateWindowsCurrentLaunchers(paths);
  const names = ["M&T", "&Co", "Smith&", "A&&B", "A||B", "A&B>C", "M^T", "M^&T", "M%OS%T", "100%", "M!T", "M(T)",
    "M & T", "M | T > U", "it's", "a,b;c=d", "Zoë&Co", "M\nT"];
  const calls = names.map(name => ["import", "bank", `C:\\${name}\\brain.manifest.json`, "--file", `C:\\${name}\\${name}.csv`,
    "--account", name, "--institution", name, "--dry-run"]);
  for (const launcher of paths.launchers) {
    const { stderr, answers } = powershell(paths, launcher, calls);
    assert.deepEqual(answers, calls.flatMap(words => [JSON.stringify(words), "exit 7"]));
    // Nothing on the error channel: the rest of a name was not run as a program either.
    assert.equal(stderr, "");
    rmSync(join(paths.localAppData, "started.txt"));
  }
});

test("a sign that Windows acts on before brain.cmd starts stops a load and says what to type", {
  skip: process.platform !== "win32",
}, t => {
  const paths = npmFixture(t);
  activateWindowsCurrentLaunchers(paths);
  writeFileSync(join(paths.localAppData, "T"), "");
  // more is a program of Windows, so the left side of the | really runs.
  const names = ["M>T", "M>>T", "M<T", "M|more", "&"];
  const load = name => ["import", "bank", "C:\\my folder\\m.json", "--institution", name, "--dry-run"];
  const { stderr, answers } = powershell(paths, paths.launchers[0], [...names.map(load), ...names.map(name => load(`"${name}"`))]);
  const words = names.flatMap(name => [JSON.stringify(load(name)), "exit 7"]);
  assert.deepEqual(answers.slice(names.length), words, "with the quotes from the advice the name arrives whole");
  assert.ok(answers.slice(0, names.length).every(line => /^exit [1-9]/u.test(line)), answers.join("\n"));
  assert.equal(stderr.match(/Nothing was loaded\./gu)?.length, names.length, stderr);
  assert.ok(stderr.includes(`Type that word with two kinds of quotes around it, like this: '"M>T"'. Then run the line again.`), stderr);
});

test("a practice load that cmd.exe gets through a pipe or at its own start never loads", {
  skip: process.platform !== "win32",
}, t => {
  const paths = npmFixture(t), started = join(paths.localAppData, "started.txt");
  activateWindowsCurrentLaunchers(paths);
  const { SystemRoot, ComSpec, TEMP } = process.env;
  const env = { SystemRoot, ComSpec, TEMP, OS: "Windows_NT", PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: `${paths.prefix};${dirname(process.execPath)};${join(SystemRoot, "System32")}` };
  const cmd = (line, input) => spawnSync(join(SystemRoot, "System32", "cmd.exe"), [line],
    { cwd: paths.localAppData, encoding: "utf8", env, input, windowsHide: true, windowsVerbatimArguments: true });
  const load = "brain import bank m.json --institution M&T --dry-run";
  for (const run of [cmd("/q", `${load}\r\n`), cmd(`/q /k ${load}`, ""), cmd("/q", `${load.replace("M&T", "Bank")}\r\n`)]) {
    assert.match(run.stderr, /Nothing was loaded\. Brain cannot see here/u);
    assert.equal(existsSync(started), false, run.stdout);
  }
  // A line that loads nothing goes on as before.
  cmd("/q", "brain status\r\n");
  assert.equal(readFileSync(started, "utf8"), '["status"]\n');
  rmSync(started);
  // The same line in a batch file: through a second cmd.exe, a pipe, another batch file and a list of names.
  const save = (name, ...rows) => writeFileSync(join(paths.localAppData, name), ["@echo off", ...rows].join("\r\n"));
  save("mine.bat", "call brain import bank m.json --institution %*");
  writeFileSync(join(paths.localAppData, "banks.txt"), "M&T");
  const file = row => { save("run.bat", row); return cmd(`/d /c ""${join(paths.localAppData, "run.bat")}" "`); };
  for (const row of [`cmd /c ${load}`, `cmd/c ${load}`, `start "" /b /wait cmd /c ${load}`, `call ${load.replace("M&T", "M|more")}`,
    'call "%~dp0mine.bat" M&T --dry-run', `call ${load.replace("M&T", "Smith & Co")}`, load.replace("&", "^&"),
    `for /f %%i in (banks.txt) do ${load.replace("M&T", "%%i")}`]) {
    const run = file(row);
    assert.equal(existsSync(started), false, row);
    assert.match(run.stderr, /Nothing was loaded\./u, row);
  }
  const quoted = load.replace("M&T", '"M&T"');
  for (const row of [`call ${quoted}`, `cmd /c ${quoted}`, 'call "%~dp0mine.bat" "M&T" --dry-run']) {
    file(row);
    assert.equal(readFileSync(started, "utf8"), '["import","bank","m.json","--institution","M&T","--dry-run"]\n', row);
    rmSync(started);
  }
});

test("a brain.cmd of an old npm that is renewed while it runs starts brain.mjs once", {
  skip: process.platform !== "win32",
}, t => {
  const paths = npmFixture(t), [, own] = paths.launchers;
  activateWindowsCurrentLaunchers(paths);
  const next = join(paths.localAppData, "next.cmd");
  writeFileSync(next, readFileSync(own));
  // It goes on reading the file behind its last line, at the position it had in the old text.
  writeFileSync(own, cases["brain.cmd"]);
  writeFileSync(paths.scriptPath, `import { renameSync } from "node:fs";
    try { renameSync(${JSON.stringify(next)}, ${JSON.stringify(own)}); } catch {}
    ${readFileSync(paths.scriptPath, "utf8")}`);
  const words = ["import", "bank", "m.json"];
  const { stderr, answers } = powershell(paths, own, [words]);
  assert.deepEqual(answers, [JSON.stringify(words), "exit 7"], stderr);
  assert.match(readFileSync(own, "utf8"), /windows-command-line\.mjs/u);
});

test("an update renews the older brain.cmd in FinancialBrain and the one beside its own tools", t => {
  const paths = npmFixture(t), [main, own] = paths.launchers;
  const older = readFileSync(main, "utf8");
  activateWindowsCurrentLaunchers(paths);
  for (const [path, entry] of [[main, "..\\FinancialBrain-v0.4.33\\node_modules"], [own, "node_modules"]]) {
    const text = readFileSync(path, "utf8");
    assert.notEqual(text, older);
    assert.match(text, /windows-command-line\.mjs/u, path);
    // The updates that owners already have look for exactly this, and must still be able to switch it.
    const targets = text.match(/(?:%dp0%|%~dp0)\\?(?:\.\.\\FinancialBrain-v\d+\.\d+\.\d+\\)?node_modules\\brain-installer\\brain\.mjs(?=")/gu);
    assert.deepEqual([...new Set(targets)], [`%dp0%\\${entry}\\brain-installer\\brain.mjs`]);
    assert.ok(text.endsWith(` & "%_prog%"  "%dp0%\\${entry}\\brain-installer\\brain.mjs" %*\r\n`), "npm's own last line");
  }
  const renewed = paths.launchers.map(path => readFileSync(path, "utf8"));
  activateWindowsCurrentLaunchers(paths);
  assert.deepEqual(paths.launchers.map(path => readFileSync(path, "utf8")), renewed);
});

/** A Setup owner: npm's brain.cmd stands beside the tools of the update, and FinancialBrain holds no start file. */
function setupOwnerFixture(t, profile) {
  const paths = npmFixture(t, profile), [, own] = paths.launchers;
  for (const name of Object.keys(cases)) rmSync(join(paths.prefix, name));
  // In a profile with an & the update itself puts the folder in quotes before these tools start (windows-update-prefix.mjs).
  if (paths.localAppData.includes("&")) writeFileSync(own, readFileSync(own, "utf8").replace(/^SET dp0=%~dp0$/imu, 'SET "dp0=%~dp0"'));
  return { ...paths, own, renewed: windowsBrainCmd("node_modules\\brain-installer\\brain.mjs") };
}
const firstLoad = paths => oldLauncherProblem({ platform: "win32", scriptPath: paths.scriptPath, dryRun: false });

test("the update of a Setup owner renews the brain.cmd beside its own tools, so the first load is typed once", t => {
  const paths = setupOwnerFixture(t), npm = readFileSync(paths.own);
  // Before the online Brain changes there is nothing to switch and nothing to refuse.
  assert.deepEqual(planWindowsCurrentLaunchers(paths), []);
  assert.deepEqual(readFileSync(paths.own), npm);
  activateWindowsCurrentLaunchers({ ...paths, platform: "darwin" });
  assert.deepEqual(readFileSync(paths.own), npm);
  activateWindowsCurrentLaunchers(paths);
  assert.deepEqual(readFileSync(paths.own), paths.renewed);
  assert.deepEqual(readdirSync(paths.prefix), ["node_modules"], "no start file appears in FinancialBrain");
  assert.deepEqual(readdirSync(dirname(paths.own)).sort(), ["brain.cmd", "node_modules"], "nothing is left beside it");
  assert.equal(firstLoad(paths), null, "the first load after the update is not stopped");
  activateWindowsCurrentLaunchers(paths);
  assert.deepEqual(readFileSync(paths.own), paths.renewed);
});

test("a brain.cmd beside the tools that cannot be renewed does not stop the update, and the first load says so", t => {
  const paths = setupOwnerFixture(t);
  // Longer than any start file: it is not read, so it is not replaced either.
  const long = Buffer.concat([readFileSync(paths.own), Buffer.alloc(17 * 1024, " ")]);
  writeFileSync(paths.own, long);
  activateWindowsCurrentLaunchers(paths);
  assert.deepEqual(readFileSync(paths.own), long, "the file is whole, as it was");
  assert.deepEqual(readdirSync(dirname(paths.own)).sort(), ["brain.cmd", "node_modules"]);
  assert.match(firstLoad(paths), /^Nothing was loaded\.[\s\S]*Windows did not let it be renewed\./u);
  // Tools that stand somewhere else keep the brain.cmd that npm wrote until their first load.
  const other = setupOwnerFixture(t), elsewhere = join(other.localAppData, "Other", "node_modules", "brain-installer");
  mkdirSync(elsewhere, { recursive: true });
  const npm = readFileSync(other.own);
  writeFileSync(join(other.localAppData, "Other", "brain.cmd"), npm);
  activateWindowsCurrentLaunchers({ ...other, scriptPath: join(elsewhere, "brain.mjs") });
  assert.deepEqual(readFileSync(join(other.localAppData, "Other", "brain.cmd")), npm);
});

test("after the update of a Setup owner one typed load arrives whole, also when the update was typed through that brain.cmd", {
  skip: process.platform !== "win32",
}, t => {
  const load = ["import", "bank", "C:\\M&T\\brain.manifest.json", "--file", "C:\\M&T\\M&T.csv", "--institution", "M&T"];
  const product = new URL("../operations/windows-current-launchers.mjs", import.meta.url).href;
  for (const [typed, profile] of [[false], [true], [false, "Ada & Jo "], [true, "Ada & Jo "]]) {
    const paths = setupOwnerFixture(t, profile), { localAppData, version } = paths;
    // Stands in for brain.mjs: update ends the way the update does, and a load asks the way brain import bank does.
    writeFileSync(paths.scriptPath, `import { appendFileSync } from "node:fs";
      import { fileURLToPath } from "node:url";
      import { activateWindowsCurrentLaunchers, oldLauncherProblem } from ${JSON.stringify(product)};
      const words = process.argv.slice(2), scriptPath = fileURLToPath(import.meta.url);
      if (words[0] === "update") activateWindowsCurrentLaunchers({ platform: "win32", scriptPath, ...${JSON.stringify({ localAppData, version })} });
      const problem = words[0] === "import" && oldLauncherProblem({ scriptPath, dryRun: words.includes("--dry-run") });
      if (problem) { console.error(problem); process.exit(1); }
      appendFileSync(${JSON.stringify(join(localAppData, "started.txt"))}, JSON.stringify(words) + "\\n");
      process.exitCode = 7;`);
    // The update page starts brain.mjs itself. An owner or a helper may type the update through brain.cmd.
    if (!typed) activateWindowsCurrentLaunchers(paths);
    const { stderr, answers } = powershell(paths, paths.own, typed ? [["update"], load] : [load]);
    assert.deepEqual(answers, [...(typed ? ['["update"]', "exit 7"] : []), JSON.stringify(load), "exit 7"], stderr);
    assert.equal(stderr, "");
    assert.deepEqual(readFileSync(paths.own), paths.renewed);
  }
});
