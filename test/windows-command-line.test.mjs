import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bankImportWordsProblem, readWindowsLine } from "../operations/windows-command-line.mjs";
import { oldLauncherProblem, windowsBrainCmd } from "../operations/windows-current-launchers.mjs";

test("the first load after an install renews the brain.cmd that npm wrote for these tools", t => {
  const local = realpathSync(mkdtempSync(join(tmpdir(), "brain tools ")));
  t.after(() => rmSync(local, { recursive: true, force: true }));
  const npm = folder => `@ECHO off\r\n"%_prog%"  "%dp0%\\${folder}node_modules\\brain-installer\\brain.mjs" %*\r\n`;
  const save = (prefix, folder) => writeFileSync(join(local, prefix, "brain.cmd"), npm(folder));
  const text = prefix => readFileSync(join(local, prefix, "brain.cmd"), "utf8");
  const tools = {};
  for (const prefix of ["FinancialBrain", "FinancialBrain-v0.4.33"]) {
    mkdirSync(join(local, prefix, "node_modules", "brain-installer"), { recursive: true });
    save(prefix, "");
    tools[prefix] = { platform: "win32", scriptPath: join(local, prefix, "node_modules", "brain-installer", "brain.mjs") };
  }
  const problem = (prefix, options) => oldLauncherProblem({ ...tools[prefix], ...options });
  assert.equal(problem("FinancialBrain-v0.4.33", { platform: "darwin" }), null);
  assert.equal(text("FinancialBrain-v0.4.33"), npm(""));
  // npm's file may have lost the --dry-run of this very line, so a real load stops once. A practice run goes on.
  assert.match(problem("FinancialBrain-v0.4.33"), /^Nothing was loaded\.[\s\S]*It is renewed now\. Run the same line again\.$/u);
  assert.equal(text("FinancialBrain-v0.4.33"), windowsBrainCmd("node_modules\\brain-installer\\brain.mjs").toString());
  assert.equal(text("FinancialBrain"), npm(""), "a brain.cmd that starts other tools is not touched");
  assert.equal(problem("FinancialBrain-v0.4.33"), null, "once is enough");
  // An update that only changed the target left this one behind.
  save("FinancialBrain", "..\\FinancialBrain-v0.4.33\\");
  assert.equal(problem("FinancialBrain-v0.4.33", { dryRun: true }), null);
  assert.equal(text("FinancialBrain"), windowsBrainCmd("..\\FinancialBrain-v0.4.33\\node_modules\\brain-installer\\brain.mjs").toString());
  assert.equal(problem("FinancialBrain-v0.4.33"), null);
  // A first install: the tools stand in FinancialBrain itself.
  save("FinancialBrain", "");
  assert.match(problem("FinancialBrain"), /renewed now/u);
  assert.equal(oldLauncherProblem({ platform: "win32", scriptPath: join(local, "source", "brain.mjs") }), null);
});

const LINE = "C:\\Windows\\system32\\cmd.exe", NAME = "C:\\My Tools\\brain.cmd";
const read = (line, name = NAME, options = {}) => readWindowsLine(line, name, { env: { OS: "Windows_NT" }, exists: () => false,
  load: !/\bstatus\b/u.test(line), ...options });

test("a line of another program gives its words back, and only cmd.exe's own signs stay with cmd.exe", () => {
  const words = (...typed) => ({ words: ["import", "bank", ...typed] });
  assert.deepEqual(read(`${LINE} /c ""${NAME}" import bank --institution M&T --dry-run"`), words("--institution", "M&T", "--dry-run"));
  assert.deepEqual(read(`"${LINE}" /c ""${NAME}" import bank "a \\"b\\" & c" "d\\\\" x\\y&z"`), words('a "b" & c', "d\\", "x\\y&z"));
  assert.deepEqual(read(`${LINE} /c C:\\brain.cmd import bank M&T`, "C:\\brain.cmd"), words("M&T"));
  // A folder written with %NAME% still works when it is there. A bank name stays as it was typed.
  assert.deepEqual(read(`${LINE} /c ""${NAME}" import bank %OS%\\a&b.csv %OS%&T"`, NAME, { exists: path => path === "Windows_NT\\a&b.csv" }),
    words("Windows_NT\\a&b.csv", "%OS%&T"));
  for (const line of ['status & echo done', 'status && echo done', 'import bank m.json > "log file.txt" 2>&1', 'import bank "M&T" --dry-run & echo done']) {
    assert.deepEqual(read(`${LINE} /c ""${NAME}" ${line}"`), { usual: true }, line);
  }
  assert.deepEqual(read(`${LINE} /c "other.cmd" & x`, NAME, { load: false }), { usual: true });
  assert.match(read(`${LINE} /c "other.cmd" & x`).stop, /Brain cannot see here/u, "a load that nobody can see");
  assert.match(read(`${LINE} /c ""${NAME}" import bank --institution & --dry-run"`).stop, /cut this line before --dry-run/u);
  assert.deepEqual(read(`${LINE} /c ""${NAME}" import bank "a b.csv" --dry-run"`), { usual: true }, "nothing for cmd.exe to change");
});

test("a line written for cmd.exe keeps its rules, and a cut one never loads", () => {
  const shell = line => `${LINE} /d /s /c ""${NAME}" ${line}"`;
  assert.deepEqual(read(shell('import bank "M&T" --dry-run')), { usual: true });
  // brain.cmd's own last line would cut the & that ^ had protected.
  assert.deepEqual(read(shell("import bank M^&T %OS% --dry-run")), { words: ["import", "bank", "M&T", "Windows_NT", "--dry-run"] });
  assert.deepEqual(read(shell("status M&T")), { usual: true });
  assert.match(read(shell("import bank M&T --dry-run")).stop, /the sign & in M&T [\s\S]*in double quotes, like this: "M&T"/u);
  // Each side of a | gets its own cmd.exe, which knows nothing of the other side.
  const pipe = `${LINE}  /S /D /c" "${NAME}" import bank --institution M"`;
  assert.match(read(pipe).stop, /cut this line at a sign \|, after the word M\./u);
  assert.deepEqual(read(pipe.replace(' M"', ' M --dry-run"')), { usual: true });
  assert.deepEqual(read(pipe.replace("import bank", "status")), { usual: true });
  // An open black window: its own line shows nothing, but it knows what was typed last.
  const typed = line => read(`"${LINE}"`, "brain", { typedLine: () => line });
  assert.match(typed("brain import bank m.json --institution M&T --dry-run").stop, /"M&T"/u);
  assert.match(typed("brain import bank m.json --institution M^&T --dry-run").stop, /"M&T"/u);
  assert.equal(typed("brain import bank m.json --institution M&T").stay, true, "the window stays open");
  assert.match(typed("call brain import bank m.json --institution M&T --dry-run").stop, /"M&T"/u);
  assert.match(typed("cd C:\\brain && brain import bank m.json --institution M&T --dry-run").stop, /"M&T"/u);
  // A start file of the owner's own hands its words on to brain.
  assert.match(typed("load.cmd import bank m.json --institution M&T --dry-run").stop, /"M&T"/u);
  for (const line of ['cd C:\\brain && brain import bank m.json && echo done', 'brain import bank m.json --institution "M&T"', 'load.cmd import bank m.json --institution "M&T"']) assert.deepEqual(typed(line), { usual: true });
  // Only the first of /c and /k says what the window does.
  for (const own of ["C:/Windows/system32/cmd.exe", "cmd /k cd /d C:/clients"]) {
    assert.match(read(own, "brain", { typedLine: () => "brain import bank m.json --institution M&T --dry-run" }).stop, /"M&T"/u, own);
  }
});

test("a load that nobody typed in its window does not start, because a lost word could not be seen", () => {
  // cmd /k and start open a window with the line. A pipe or a file full of lines types nothing.
  for (const typed of ["", undefined, "cmd < lines.txt", "other.cmd", ")"]) {
    for (const line of [LINE, `${LINE} /k brain import bank m.json --institution M&T --dry-run`]) {
      const { stop, stay } = read(line, "brain", { typedLine: () => typed });
      assert.match(stop, /^Nothing was loaded\. Brain cannot see here [\s\S]*Open PowerShell and run the brain line there\.$/u, typed);
      assert.equal(stay, true, "the window stays open");
    }
  }
});

test("a load from a batch file is stopped when cmd.exe cut its line there", t => {
  const cwd = mkdtempSync(join(tmpdir(), "brain batch "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const calls = (row, line = `${LINE} /c ""${join(cwd, "load files.bat")}" "`, env = {}, load = true) => {
    writeFileSync(join(cwd, "load files.bat"), `@echo off\r\nset X=1\r\n${row}\r\npause\r\n`);
    return readWindowsLine(line, NAME, { env, cwd, load, typedLine: () => line });
  };
  const row = name => `call "${NAME}" import bank m.json --institution ${name} --dry-run > log.txt`;
  const stopped = calls(row("M&T"));
  assert.match(stopped.stop, /the sign & in M&T [\s\S]*in double quotes, like this: "M&T"/u);
  assert.equal(stopped.stay, true, "the batch file goes on");
  assert.match(calls(row("%BANK%"), undefined, { BANK: "M&T" }).stop, /M&T/u);
  assert.match(calls(`for %%f in (*.csv) do brain import bank m.json --file "%%f" --institution M&T --dry-run`).stop, /M&T/u);
  assert.match(calls(row("M&T"), '"load files.bat"').stop, /M&T/u, "typed in a black window");
  assert.deepEqual(calls(row("Bank"), '"load files.bat"'), { usual: true });
  assert.match(calls("call other.bat", '"load files.bat"').stop, /Brain cannot see here/u, "the load stands in a file that was not read");
  // The line stands in a second batch file that the first one calls.
  const second = name => writeFileSync(join(cwd, "one account.cmd"), `@call "%~dp0load files.bat"\r\nrem ${row("M&T")}\r\n${row(name)}\r\n`);
  second("M&T");
  assert.match(calls('if exist m.json call "%~dp0one account.cmd" m.json').stop, /M&T/u);
  second('"M&T"');
  for (const line of [undefined, '"load files.bat"']) assert.deepEqual(calls('call "one account" m.json', line), { usual: true }, "a line in rem does not run");
  assert.match(calls('"%BRAIN%" import bank m.json --institution M&T --dry-run').stop, /M&T/u, "brain stands in a name of its own");
  for (const fine of [row('"M&T"'), row("Bank"), 'brain import bank m.json --institution "M&T" & pause']) assert.deepEqual(calls(fine), { usual: true }, fine);
  // A command that loads nothing goes on in every file.
  for (const other of ["brain status M&T", "rem nothing", row("M&T")]) assert.deepEqual(calls(other, undefined, {}, false), { usual: true }, other);
  // A load that came from somewhere else than the lines that Brain can read does not.
  assert.match(calls("rem nothing").stop, /Brain cannot see here/u);
  const gone = `${LINE} /c ""${join(cwd, "gone.bat")}" "`;
  assert.match(readWindowsLine(gone, NAME, { env: {}, cwd }).stop, /Brain cannot see here/u);
  assert.deepEqual(readWindowsLine(gone, NAME, { env: {}, cwd, load: false }), { usual: true });
});

test("a second cmd.exe or a pipe cannot take --dry-run away unseen", () => {
  // The first cmd.exe cut these lines at the & in M&T. Two blanks, or cmd without its folder, show that there was one.
  const cut = "brain import bank m.json --institution M";
  for (const line of [`cmd  /c ${cut}`, `cmd /c ${cut}`, `cmd.exe  /d /s /c ${cut}`, `${LINE}  /c ${cut}`, `cmd  /c call ${cut}`,
    `cmd  /c ""${NAME}" import bank m.json --institution "M`, `cmd  /c "brain import bank m.json --institution "`, "cmd  /c brain ingest m.json --path C:\\R"]) {
    assert.match(read(line, line.includes(NAME) ? NAME : "brain").stop, /^Nothing was loaded\. Brain cannot see here [\s\S]*Open PowerShell/u, line);
  }
  assert.match(read(`cmd  /c ${NAME.replace("My ", "My")} import bank m.json --institution M`, NAME.replace("My ", "My")).stop, /Brain cannot see here/u);
  // Nothing is lost when the line stands in quotes as a whole, or when --dry-run is there.
  for (const line of [`cmd  /c "${cut}"`, `cmd  /c ${cut} --dry-run`, `cmd  /c ""${NAME}" import bank m.json --institution M"`, "cmd  /c brain status M"]) {
    assert.deepEqual(read(line, line.includes(NAME) ? NAME : "brain"), { usual: true }, line);
  }
  // PowerShell and other programs name the folder of cmd.exe and leave one blank. They cut nothing.
  for (const line of [`"${LINE}" /c ${cut}`, `${LINE} /d /s /c "${cut}"`, "cmd /c brain load m.json"]) assert.deepEqual(read(line, "brain"), { usual: true }, line);
  assert.deepEqual(read(`cmd /c "${NAME}" import bank m.json --institution M&T`), { words: ["import", "bank", "m.json", "--institution", "M&T"] });
  // One side of a |, with another word or a file of the owner's own before the load.
  for (const start of ["call brain", "load.cmd"]) {
    const side = `${LINE}  /S /D /c" ${start} import bank m.json --institution First`;
    assert.match(read(`${side}"`, "brain").stop, /cut this line at a sign \|, after the word First\./u);
    assert.deepEqual(read(`${side} --dry-run"`, "brain"), { usual: true });
  }
  // cmd.exe fills in %BANK% before it looks for signs.
  assert.match(read(`${LINE} /d /s /c "brain import bank m.json --institution %BANK% --dry-run"`, "brain", { env: { BANK: "M&T" } }).stop, /M&T/u);
});

test("a file of the owner's own that hands its words on to a load cannot lose --dry-run unseen", t => {
  const cwd = mkdtempSync(join(tmpdir(), "brain batch "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const save = (name, ...rows) => writeFileSync(join(cwd, name), ["@echo off", ...rows].join("\r\n"));
  save("mine.bat", "call brain import bank m.json --institution %*");
  const env = { BANK: "M&T", PLAIN: "Bank", QUOTED: '"M&T"' };
  const from = (...rows) => {
    save("run.bat", ...rows);
    return readWindowsLine(`${LINE} /c ""${join(cwd, "run.bat")}" "`, "brain", { env, cwd });
  };
  const typed = line => readWindowsLine(`"${LINE}"`, "brain", { env: {}, cwd, typedLine: () => line });
  for (const line of ["mine.bat", "mine", ".\\mine.bat", "call mine", 'call "%~dp0mine.bat"', "if exist m.json mine.bat"].map(each => each.replace(".\\", "./"))) {
    assert.match(from(`${line} M&T --dry-run`).stop, /the sign & in M&T /u, line);
    assert.deepEqual(from(`${line} "M&T" --dry-run`), { usual: true }, line);
  }
  assert.match(typed("mine M&T --dry-run").stop, /the sign & in M&T /u);
  assert.deepEqual(typed('mine "M&T" --dry-run'), { usual: true });
  assert.match(readWindowsLine(`${LINE} /c ""${join(cwd, "mine.bat")}" M&T --dry-run"`, "brain", { env: {}, cwd }).stop, /the sign & in M&T /u);
  // A part of the same file, and a line that goes on after a ^.
  const part = [":one", "call brain import bank m.json --institution %1 %2"];
  assert.match(from("call :one M&T --dry-run", "goto :eof", ...part).stop, /the sign & in M&T /u);
  assert.deepEqual(from('call :one "M&T" --dry-run', "goto :eof", ...part), { usual: true });
  assert.match(from("call brain import bank m.json ^", "  --institution M&T ^", "  --dry-run").stop, /the sign & in M&T /u);
  // What cmd.exe fills in later: Brain cannot know whether it holds a sign.
  const load = name => `brain import bank m.json --institution ${name} --dry-run`;
  const unknown = (name, safe) => `Nothing was loaded. Brain cannot see what stands in ${name}. A sign like & in it would cut the line.\n` +
    `Type that word in double quotes, like this: "${safe}". Then run the line again.`;
  for (const [row, name, safe] of [[`for /f %%i in (banks.txt) do ${load("%%i")}`, "%%i", "%%~i"], [`(${load("!BANK!")})`, "!BANK!", "!BANK!"]]) {
    assert.equal(from(row).stop, unknown(name, safe));
    assert.deepEqual(from(row.replace(`institution ${name}`, `institution "${safe}"`)), { usual: true });
  }
  assert.deepEqual(from(`(${load("!PLAIN!")})`), { usual: true }, "there is no sign in it");
  assert.deepEqual(from(load("%QUOTED%")), { usual: true });
  assert.match(from(load('%QUOTED:"=%')).stop, /the sign & in M&T /u, "the quotes are taken off");
  assert.deepEqual(from(load('"%QUOTED:"=%"')), { usual: true });
  assert.deepEqual(from(`for /f %%i in (banks.txt) do call ${load("%%i")}`), { usual: true }, "call gives up at a sign by itself");
  // The names in this list have quotes of their own, so "%%i" gets a second pair and the sign stands outside again.
  assert.equal(from(`for %%i in ("M&T") do ${load('"%%i"')}`).stop, unknown("%%i", "%%~i"));
  // The same with "%1". %~1 takes the quotes off. Both are fine as long as no name with a sign is handed on.
  for (const name of ['"%1"', "%~1"]) {
    save("one.bat", load(name));
    assert.equal(from('call one.bat "M&T"').stop, unknown(name.replaceAll('"', ""), "%~1"));
    assert.deepEqual(from("call one.bat Bank"), { usual: true });
  }
  for (const name of ['"%~1"', "%1"]) {
    save("one.bat", load(name));
    assert.deepEqual(from('call one.bat "M&T"'), { usual: true });
  }
  // M^&T is whole in this line, but bare in brain.cmd or in the owner's own file.
  assert.match(from(load("M^&T")).stop, /the sign & in M&T /u);
  assert.match(from("mine.bat M^&T --dry-run").stop, /the sign & in M&T /u);
  // Smith & Co without quotes: Co --dry-run is a command of its own for cmd.exe.
  for (const row of [load("Smith & Co"), "call mine.bat Smith & Co --dry-run", load("^&")]) {
    assert.match(from(row).stop, /cut this line before --dry-run, at a sign that stands alone\.\n.*the whole name in double quotes, like this: "Smith & Co"/u, row);
  }
  assert.match(typed(load("Smith & Co")).stop, /cut this line before --dry-run/u);
  // Every command of a line counts, and a second one takes nothing away from the first.
  assert.match(from(`cd clients & call mine.bat M&T --dry-run`).stop, /the sign & in M&T /u);
  assert.match(from(`${load("Bank")} & ${load("M&T")}`).stop, /the sign & in M&T /u);
  assert.match(typed(`brain status & ${load("M&T")}`).stop, /the sign & in M&T /u);
  assert.deepEqual(from(`brain import bank m.json --institution Bank && ${load('"M&T"')} > log.txt & echo done`), { usual: true });
});

test("a bank import refuses words that cannot be what was typed", () => {
  const problem = (...words) => bankImportWordsProblem(["C:\\my folder\\m.json", ...words]);
  assert.equal(problem("--file", "C:\\a --b.csv", "--institution", "M&T", "--account", "a", "--dry-run"), null);
  assert.equal(problem(), null);
  // PowerShell 5.1 makes one word of everything behind a single ".
  assert.match(problem("--institution", "MT --dry-run"), /Several words arrived as one: MT --dry-run/u);
  assert.match(problem("--file", 'C:\\My Files" --institution', "Bank"), /Several words arrived as one/u);
  assert.match(problem("--institution", "M\r\nT"), /There is a line break inside "M\\r\\nT"/u);
  assert.match(problem("--file", "a.csv", "–dry-run"), /does not know the word –dry-run[\s\S]*two short dashes/u);
  assert.match(problem("--file", "C:\\My", "Files\\a.csv"), /does not know the word Files\\a\.csv[\s\S]*needs quotes/u);
  assert.match(problem("--dry-run", "yes"), /does not know the word yes/u);
});
