/**
 * The words of a brain.cmd line, the way they were typed.
 *
 * Windows starts a .cmd file through cmd.exe, and cmd.exe reads the line before the file runs.
 * PowerShell puts quotes only around a word with a space, so at the & in M&T cmd.exe cut the line.
 * --dry-run stood behind it: a practice run really loaded a bank file. For a line that holds a sign
 * of cmd.exe, brain.cmd starts this file instead of brain.mjs. Either brain.mjs gets the words
 * whole, or a command that loads something stops before it does.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

/** Exit codes for brain.cmd: run the line the usual way, or go back to the black window or batch file that called. */
export const WINDOWS_LINE_USUAL = 3001, WINDOWS_LINE_STOPPED = 3002;

export const LOADS = new Set(["import", "ingest", "ingest-file", "load", "folder", "custom-api"]);
const LOAD_LINE = new RegExp(`(?:\\bbrain(?:\\.cmd)?"?\\s+(?=(?:${[...LOADS].join("|")})\\b)|\\b(?=import\\s+bank\\s))(.*)$`, "iu");

/** What cmd.exe fills into a line by itself: %1, %%i and !name!. A sign in it can cut the line. */
const FILLED_IN = /^(?:%\d|%~[a-z$:]*\d|%%~?[a-z]|%[a-z](?![\w%])|%~[a-z]+(?![\w%])|![^!\s]+!)/iu;

/**
 * Split like node.exe does (Microsoft C rules), and note where cmd.exe sees a sign outside quotes or fills something
 * in. `rest` is what stands behind a sign that begins a second command.
 */
function split(text) {
  const words = [], filled = [];
  let i = 0, cut, sent, meant = false, rest;
  for (;;) {
    while (text[i] === " " || text[i] === "\t") i++;
    if (i >= text.length) break;
    // A sign that stands alone was typed for cmd.exe: a second command, a pipe or a log file.
    const alone = /^(?:&&?|\|\|?)(?=\s|$)/u.exec(text.slice(i))?.[0];
    if (alone) { meant = true; rest = text.slice(i + alone.length); break; }
    const file = /^\d?(?:>>?|<)(&\d)?[ \t]*/u.exec(text.slice(i));
    if (file) { meant = true; i += file[0].length; if (file[1]) continue; }
    let word = "", quoted = false, cmdQuoted = false, sign;
    const names = [];
    for (; i < text.length && (quoted || !/[ \t]/u.test(text[i])); i++) {
      let slashes = 0;
      while (text[i] === "\\") { slashes++; i++; }
      const quote = text[i] === '"';
      word += "\\".repeat(quote ? slashes >> 1 : slashes);
      if (quote) cmdQuoted = !cmdQuoted;
      if (quote && slashes % 2 === 0) {
        if (!quoted || text[i + 1] !== '"') { quoted = !quoted; continue; }
        i++; cmdQuoted = !cmdQuoted;
      }
      if (i >= text.length || (!quoted && /[ \t]/u.test(text[i]))) break;
      if (!cmdQuoted && /[&|<>]/u.test(text[i])) sign ??= text[i];
      const name = FILLED_IN.exec(text.slice(i))?.[0];
      if (name) names.push({ name, bare: !cmdQuoted });
      word += text[i];
    }
    if (file) continue;
    words.push(word);
    filled.push(...names.map(each => ({ ...each, word })));
    // Here a | can only be ||, which cuts like & does: one | gives each side its own cmd.exe (see below).
    if (sign === "&" || sign === "|") cut ??= { sign, word };
    else if (sign && !cut) sent ??= { sign, word };
  }
  return { words, cut, sent, meant, filled, rest };
}

/** cmd.exe drops a ^ outside quotes and takes the next sign as it is. */
const caret = (text, neutral) => text.replace(/"[^"]*"?|\^([\s\S])/gu, (whole, sign) => sign === undefined ? whole : neutral ?? sign);

/** PowerShell takes the outer quotes off and hands the inner ones to cmd.exe. */
const inQuotes = (word, powershell) => powershell
  ? `with two kinds of quotes around it, like this: '"${word}"'` : `in double quotes, like this: "${word}"`;
const lost = ({ sign, word }, powershell) => ({ stop:
  `Nothing was loaded. Windows read the sign ${sign} in ${word} as an order to itself, so the words did not arrive whole.\n` +
  `Type that word ${inQuotes(word, powershell)}. Then run the line again.` });
const CANNOT_SEE = { stay: true, stop: "Nothing was loaded. Brain cannot see here how the line was typed. Windows may have cut off a word, for example --dry-run.\n" +
  "Open PowerShell and run the brain line there." };

/** The line that was typed last in an open black window; doskey.exe is a part of Windows. */
function lastTypedLine() {
  const run = spawnSync(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "doskey.exe"), ["/history"],
    { encoding: "latin1", stdio: ["inherit", "pipe", "ignore"], timeout: 10_000 });
  return run.stdout?.trim().split(/\r?\n/u).at(-1);
}

/**
 * The commands that lead to a load: `row` holds the words after brain, or, with `calls`, the whole command that
 * starts a batch file with a load in it, because that file may hand its own words on.
 */
function loadLines(text, { folders, fill, seen = new Map() }) {
  const options = { folders, fill, seen }, whole = fill(text), { rest } = split(whole);
  const line = rest === undefined ? whole : whole.slice(0, whole.length - rest.length), row = LOAD_LINE.exec(line)?.[1];
  const starts = [line.replace(/^[\s@(]+/u, ""), ...line.split(/\b(?:call|do|else)\s+/iu).slice(1),
    ...[...line.matchAll(/"[^"]+\.(?:bat|cmd)"|[^\s"&|<>()@]+\.(?:bat|cmd)\b/giu)].map(([file]) => file)];
  const inside = starts.flatMap(start => {
    const name = [/^"*([^"]+?\.(?:bat|cmd))(?=["\s]|$)/iu, /^"([^"]+)"/u, /^"*([^"\s]+)/u].map(form => form.exec(start)?.[1]).find(Boolean);
    if (!name || /(?:^|[\\/])brain(?:\.cmd)?$/iu.test(name)) return [];
    if (!seen.has(name)) seen.set(name, []).set(name, batchFile(name, options));
    return seen.get(name);
  });
  const here = row !== undefined ? [{ line, row, rest }] : inside.length ? [{ line, row: line, rest, calls: true }] : [];
  return [...here, ...inside, ...(rest === undefined ? [] : loadLines(rest, options))];
}

/** The same for each line of a batch file, or nothing when it is not there or loads nothing. */
function batchFile(name, options) {
  for (const path of options.folders.flatMap(folder => [name, `${name}.bat`, `${name}.cmd`].map(file => resolve(folder, file)))) {
    if (!/\.(?:bat|cmd)$/iu.test(path)) continue;
    let text;
    try { text = readFileSync(path, "latin1"); } catch { continue; /* not this one */ }
    // A ^ at the end of a line joins the next one to it. A line that begins with : is a mark or a remark.
    const lines = text.replace(/\^\r?\n/gu, "").replace(/%~dp0/giu, () => `${dirname(path)}/`).split(/\r?\n/u)
      .filter(line => line.trim() && !/^[\s@]*(?:rem\b|:)/iu.test(line));
    const found = lines.flatMap(line => loadLines(line, options));
    // call :mark runs a part of the same file with words of its own.
    if (found.length) found.push(...lines.filter(line => /\bcall\s+:/iu.test(line)).map(options.fill).map(line => ({ line, row: line, calls: true })));
    return found;
  }
  return [];
}

/** Why one of these commands may have lost words, as { stop: message }, or nothing. */
function lostWords(commands, value) {
  // What a !name! stands for can be looked up. What %%i or %1 stands for cannot.
  const harmless = name => name.startsWith("!") && !/[&|<>]/u.test(value(name.slice(1, -1)) ?? "");
  // Does a word that goes to a batch file hold a sign, or something that nobody can see here?
  const handsOnSign = commands.some(({ calls, row }) => {
    const { words, filled } = split(row);
    return calls && (words.some(word => /[&|<>]/u.test(word) && !/\.(?:bat|cmd)$/iu.test(word)) ||
      filled.some(({ name }) => !/\d$/u.test(name) && !harmless(name)));
  });
  for (const { line, row, rest = "", calls } of commands) {
    // A sign that ^ protects here stands bare in the next line that takes the words over.
    const first = split(caret(row, "_")), next = split(caret(caret(row), "_"));
    const sign = first.cut ?? next.cut ?? [first.sent, next.sent].find(each => each && !(calls && /\.(?:bat|cmd)\b/iu.test(each.word)));
    if (sign) return lost(sign, false);
    if ((/\^[&|<>]/u.test(row) && first.words.length !== next.words.length) ||
        (!first.words.includes("--dry-run") && /(?:^|\s)--dry-run\b/u.test(rest) && !LOAD_LINE.test(rest))) {
      return { stop: "Nothing was loaded. Windows cut this line before --dry-run, at a sign that stands alone.\n" +
        'If the sign belongs to a name, type the whole name in double quotes, like this: "Smith & Co". Then run the line again.' };
    }
    // call reads its line once more and gives up at a sign, so there only %1 can bring one in: %~1 without quotes, or "%1"
    // with a second pair of them. In a for loop "%%i" has a second pair when the names in its list have quotes.
    const called = /\bcall\s/iu.test(line), list = /[&|<>]/u.test(line.slice(0, line.length - row.length));
    const open = first.filled.find(({ name, bare }) => /\d$/u.test(name) ? handsOnSign && bare === name.includes("~")
      : !called && !harmless(name) && (bare || (list && !/[~!]/u.test(name))));
    if (open) {
      const safe = open.word.replace(open.name, name => name.replace(/^(%%?)(?=[a-z\d])/iu, "$1~"));
      return { stop: `Nothing was loaded. Brain cannot see what stands in ${open.name}. A sign like & in it would cut the line.\n` +
        `Type that word ${inQuotes(safe, false)}. Then run the line again.` };
    }
  }
}

/**
 * What to do with the line that Windows received: { words }, { stop: message } or { usual: true }.
 * `name` is brain.cmd the way the caller wrote it, and `load` says that its first word loads something.
 * A stop for a black window or a batch file has `stay`.
 */
export function readWindowsLine(line, name, { env = process.env, cwd = process.cwd(), exists = existsSync, typedLine = lastTypedLine, load = true } = {}) {
  const usual = { usual: true };
  const body = /^(?:"[^"]*"|\S+) \/c (.*)$/isu.exec(line)?.[1];
  // Without /c, or with /k before it, this is an open black window. Its line says nothing about
  // brain.cmd. The window knows what was typed.
  const program = /^\s*(?:"[^"]*"|\S*?cmd(?:\.exe)?(?=[\s/]|$)|[^\s/]+)/iu.exec(line)?.[0] ?? "", switches = line.slice(program.length);
  const window = /\/([ck])/iu.exec(switches)?.[1].toLowerCase() !== "c";
  const text = (window ? typedLine() : body ?? /\/c"? *(.*)$/isu.exec(switches)[1]) ?? "";
  let typed = null;
  for (const [before, after] of [[`""${name}"`, '"'], [`"${name}"`, ""], [`"${name} `, '"'], [`${name} `, ""]]) {
    if (!name || !text.toLowerCase().startsWith(before.toLowerCase())) continue;
    typed = text.slice(before.length);
    if (typed.endsWith(after)) typed = typed.slice(0, typed.length - after.length);
    break;
  }
  // Another program started brain.cmd itself, by its full path. It knows nothing of cmd.exe, so every
  // sign belongs to a word. Any other line was written for cmd.exe.
  const direct = typed !== null && body !== undefined && /[\\/]/u.test(name);
  const known = Object.fromEntries(Object.entries({ CD: cwd, ...env }).map(([key, value]) => [key.toUpperCase(), value]));
  // %NAME:"=% takes the quotes off a value, so there every sign in it counts.
  const value = key => known[key.toUpperCase()] ?? known[key.split(":")[0].toUpperCase()]?.replaceAll('"', "");
  const fill = word => word.replace(/%%|%[*\d]|%~[a-z$:]*\d|%([^%]+)%/giu, (whole, key) => (key && value(key)) ?? whole);
  // At its own start cmd.exe takes the first and the last quote of the line off.
  const inner = !window && text.startsWith('"') ? text.slice(1).replace(/"(?=[^"]*$)/u, "") : text;
  const { words, cut, sent, meant } = split(typed ?? inner), loads = direct ? LOADS.has(words[0]) : load;
  if (loads && !window && !cut && !words.includes("--dry-run") && (typed !== null || words.length > 1)) {
    // cmd.exe runs each side of a | in its own copy, which sees only its own words.
    if (/^\s*\/S \/D \/c"/iu.test(switches)) {
      return { stop: `Nothing was loaded. Windows cut this line at a sign |, after the word ${words.filter(Boolean).at(-1)}.\n` +
        `If the sign belongs to a name, type that word ${inQuotes("First|Bank", true)}. If not, load without the |.` };
    }
    // A window or a batch file that starts a second cmd.exe cuts the line before that one gets it, and leaves two
    // blanks behind its name. cmd/c leaves one, and so does a program that starts cmd without its folder. Only a
    // line that stands in quotes as a whole is safe from the cut.
    const second = /^\s{2}/u.test(switches) || (!/[\\/]/u.test(program) && (typed === null || /^\s*import\s/iu.test(typed)));
    if (second && !/^".*\S"\s*$/su.test(text)) return CANNOT_SEE;
  }
  if (!direct) {
    if (typed !== null && !window) {
      // M^&T reaches brain.cmd as M&T, and brain.cmd's own last line would be cut there.
      const shell = fill(typed), first = split(caret(shell, "_")), next = split(caret(caret(shell), "_"));
      if (!first.cut && !first.sent && !first.meant && !next.meant && (next.cut || next.sent)) return { words: split(caret(shell)).words };
    }
    if (!load) return usual;
    // cmd /k and start open a window with the line, a pipe types nothing, and a batch file may be one that Brain
    // does not find: a lost word cannot be seen.
    const commands = loadLines(inner, { fill, folders: [cwd, ...(known.PATH ?? "").split(";").filter(Boolean)] });
    if (!commands.length) return CANNOT_SEE;
    const stopped = lostWords(commands, value);
    return stopped ? { ...stopped, stay: window || typed === null } : usual;
  }

  if (sent) return loads ? lost(cut ?? sent, true) : usual;
  // A log file or a second command is fine for a load, but no sign may take its --dry-run away.
  if (meant && loads && /\s--dry-run\b/iu.test(typed) && !words.includes("--dry-run")) {
    return { stop: "Nothing was loaded. Windows cut this line before --dry-run, at a sign that stands alone.\n" +
      `If the sign is a name, type it ${inQuotes("&", true)}. Then run the line again.` };
  }
  // Nothing for cmd.exe to change: brain.cmd's last line hands the words over as they are.
  if ((meant && !cut) || !/[&|<>^%!\r\n]/u.test(typed)) return usual;
  // cmd.exe fills in %USERPROFILE% and the like. That stays so for a file or folder that is there.
  return { words: words.map(word => {
    const filled = fill(word);
    return filled !== word && !exists(word) && exists(filled) ? filled : word;
  }) };
}

/** brain.cmd left the untouched line in BRAIN_CMD_LINE. Returns the exit code. */
async function run(env = process.env) {
  const { BRAIN_CMD_LINE: line = "", BRAIN_CMD_NAME: name = "" } = env, load = env._sign === "load";
  for (const key of ["BRAIN_CMD_LINE", "BRAIN_CMD_NAME", "_sign", "_cli", "_prog", "dp0"]) delete env[key];
  const { words, stop, stay } = readWindowsLine(line, name, { env, load });
  // On the error channel: at a > Windows has already turned the normal output into a file.
  if (stop) { console.error(stop); return stay ? WINDOWS_LINE_STOPPED : 1; }
  if (!words) return WINDOWS_LINE_USUAL;
  const brain = spawn(process.execPath, [fileURLToPath(new URL("../brain.mjs", import.meta.url)), ...words], { stdio: "inherit" });
  // Ctrl+C reaches brain.mjs by itself. This program only waits for its answer.
  for (const signal of ["SIGINT", "SIGBREAK"]) process.on(signal, () => {});
  return new Promise((resolve, reject) => { brain.on("error", reject).on("exit", code => resolve(code ?? 1)); });
}

/**
 * Why these words after `brain import bank` cannot be what was typed, or null; the first is the manifest.
 * PowerShell 5.1 passes on a single " in a name as it is, and everything behind it becomes one word,
 * --dry-run included. A word that belongs to no option was ignored: a mistyped --dry-run really loaded.
 */
export function bankImportWordsProblem(words) {
  const joined = words.find(word => /\s--(?:file|format|account|account-kind|institution|currency|entity|entity-label|dry-run)(?:\s|$)/u.test(word));
  if (joined) {
    return `Nothing was loaded. Several words arrived as one: ${joined}\n` +
      '      A single " in a name does this, and so does a \\ at the end of a folder name. Leave that sign out and run the line again.';
  }
  // Of an option that stands twice only the last one counted: of two files one was left out without a word.
  const twice = words.find((word, at) => /^--[a-z]/u.test(word) && words.indexOf(word) < at);
  if (twice) {
    return `Nothing was loaded. ${twice} stands twice in this line, and only the last one would count.\n` +
      (twice === "--file" ? "      Load one file at a time: run the line once for each file." : "      Type it once and run the line again.");
  }
  const broken = words.find(word => /[\r\n]/u.test(word));
  if (broken) {
    return `Nothing was loaded. There is a line break inside ${JSON.stringify(broken)}.\n` +
      "      Type the whole command on one line and run it again.";
  }
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === "--dry-run") continue;
    if (word.startsWith("--")) { if (words[i + 1] !== undefined && !words[i + 1].startsWith("--")) i++; continue; }
    return `Nothing was loaded. This command does not know the word ${word}\n` + (/^[-‐-―−]/u.test(word)
      ? "      An option begins with two short dashes, for example --dry-run."
      : "      A name or a file with a space in it needs quotes around it.");
  }
  return null;
}

if (basename(process.argv[1] ?? "") === "windows-command-line.mjs") process.exitCode = await run();
