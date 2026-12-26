import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readStableRegularFile } from "./package-bundle-verifier.mjs";
import { replaceFileWithRetrySync } from "./rename-retry.mjs";
import { LOADS, WINDOWS_LINE_STOPPED, WINDOWS_LINE_USUAL } from "./windows-command-line.mjs";

const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const ENTRY = "node_modules/brain-installer/brain.mjs";
const readLauncher = path => readStableRegularFile(path, {
  maxBytes: 16 * 1024, failureCode: "WINDOWS_BRAIN_LAUNCHER_UNSAFE",
});

function exists(path) {
  try { lstatSync(path); return true; }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function requireCanonical(path) {
  if (realpathSync(path).toLowerCase() !== path.toLowerCase()) {
    throw new Error("Windows Brain launcher path redirects outside its expected location");
  }
}

const CMD_ENTRY = /((?:%dp0%|%~dp0)\\?)((?:\.\.\\FinancialBrain-v\d+\.\d+\.\d+\\)?node_modules\\brain-installer\\brain\.mjs)(?=")/gu;

/**
 * npm's brain.cmd with one addition. PowerShell starts it through cmd.exe, which
 * cuts the line at an & without spaces (the bank name M&T) before this file runs:
 * --dry-run was lost and a practice run really loaded. For a line that loads or that
 * holds a sign of cmd.exe, windows-command-line.mjs gets the line the way Windows
 * received it, and EXIT keeps cmd.exe from running the rest of a name as a program.
 * Every other line, and every line for tools without that module, runs npm's last line.
 */
export function windowsBrainCmd(entry) {
  return Buffer.from([
    "@ECHO off",
    "GOTO start",
    // An old npm brain.cmd that is replaced while it runs goes on reading here, at its own old position.
    // Without these empty lines it could run brain.mjs a second time.
    "\r\n".repeat(500) + "EXIT /b %ERRORLEVEL%",
    ":find_dp0",
    'SET "dp0=%~dp0"',
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    `SET "_cli=%dp0%\\${entry}"`,
    "",
    'IF NOT EXIST "%_cli%\\..\\operations\\windows-command-line.mjs" GOTO run',
    'SET "BRAIN_CMD_NAME=%~0"',
    'SET "_sign="',
    'IF "!!"=="" SET "_sign=1"',
    "SETLOCAL EnableDelayedExpansion",
    'SET "BRAIN_CMD_LINE=!CMDCMDLINE!"',
    `FOR %%W IN (${[...LOADS].join(" ")}) DO IF /I "%~1"=="%%W" (SET "_sign=load" & GOTO check)`,
    'IF "!BRAIN_CMD_LINE:/c=!"=="!BRAIN_CMD_LINE!" GOTO usual',
    'FOR %%C IN ("&" "|" "<" ">" "^" "%%" "/S /D /c") DO IF NOT "!BRAIN_CMD_LINE:%%~C=!"=="!BRAIN_CMD_LINE!" SET "_sign=1"',
    'FOR /F "delims=" %%L IN ("!BRAIN_CMD_LINE!") DO IF NOT "%%L"=="!BRAIN_CMD_LINE!" SET "_sign=1"',
    "IF NOT DEFINED _sign GOTO usual",
    ":check",
    // One line: an update may replace this file while brain.mjs runs, and cmd.exe must not read on in it.
    // EXIT /B goes back to an open black window or a batch file. EXIT alone would close it.
    `"!_prog!" "!_cli!\\..\\operations\\windows-command-line.mjs" & IF "!ERRORLEVEL!"=="${WINDOWS_LINE_STOPPED}" (EXIT /B 1) ELSE IF NOT "!ERRORLEVEL!"=="${WINDOWS_LINE_USUAL}" EXIT !ERRORLEVEL!`,
    ":usual",
    "ENDLOCAL",
    ":run",
    // npm's own last line, word for word: other programs find the tools of this PC by it.
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${entry}" %*`,
    "",
  ].join("\r\n"));
}

// The npm launchers of the shells keep their argument forwarding, exit status and
// Node lookup; only the Node entrypoint argument changes. brain.cmd is renewed.
export function planWindowsCurrentLaunchers({ platform, localAppData, scriptPath, version }) {
  if (platform !== "win32" || !localAppData || !isAbsolute(localAppData)) return [];
  const root = realpathSync(localAppData);
  const prefix = join(root, "FinancialBrain");
  const candidate = dirname(dirname(dirname(scriptPath)));
  const candidateName = basename(candidate);
  if (dirname(candidate).toLowerCase() !== root.toLowerCase() ||
      !/^FinancialBrain-v\d+\.\d+\.\d+$/iu.test(candidateName) ||
      scriptPath.toLowerCase() !== join(candidate, ENTRY).toLowerCase() ||
      !exists(join(prefix, "brain.cmd"))) return [];
  if (!VERSION.test(version) || candidateName.toLowerCase() !== `financialbrain-v${version}`) {
    throw new Error("Windows Brain launcher version does not match the running release");
  }
  requireCanonical(prefix);
  requireCanonical(scriptPath);
  const packagePath = join(dirname(scriptPath), "package.json");
  requireCanonical(packagePath);
  const pkg = JSON.parse(readStableRegularFile(packagePath, { maxBytes: 64 * 1024 }));
  if (pkg.name !== "brain-installer" || pkg.version !== version || pkg.bin?.brain !== "./brain.mjs") {
    throw new Error("Windows Brain launcher package identity does not match the running release");
  }

  const replacements = [];
  for (const name of ["brain", "brain.ps1", "brain.cmd"]) {
    const path = join(prefix, name);
    if (name !== "brain.cmd" && !exists(path)) continue;
    const before = readLauncher(path);
    const batch = name === "brain.cmd";
    const entryPattern = batch ? CMD_ENTRY
      : /\/(?:\.\.\/FinancialBrain-v\d+\.\d+\.\d+\/)?node_modules\/brain-installer\/brain\.mjs(?=")/gu;
    const text = before.toString("utf8");
    if (!Buffer.from(text).equals(before) || !text.match(entryPattern)) {
      throw new Error("Windows Brain launcher is not a recognized npm entrypoint");
    }
    const after = batch ? windowsBrainCmd(`..\\${candidateName}\\${ENTRY.replaceAll("/", "\\")}`)
      : Buffer.from(text.replace(entryPattern, `/../${candidateName}/${ENTRY}`));
    replacements.push({ path, before, after });
  }
  return [...replacements, ...planOwnLaunchers(scriptPath).filter(own => !replacements.some(({ path }) => path === own.path))];
}

/** Each brain.cmd that starts these tools: npm wrote one beside them, and the one in FinancialBrain may point here. */
function planOwnLaunchers(scriptPath) {
  const folder = dirname(dirname(dirname(scriptPath))), main = join(dirname(folder), "FinancialBrain");
  if (basename(dirname(dirname(scriptPath))) !== "node_modules") return [];
  return (main.toLowerCase() === folder.toLowerCase() ? [folder] : [folder, main]).flatMap(prefix => {
    const path = join(prefix, "brain.cmd");
    if (!exists(path)) return [];
    const before = readLauncher(path);
    const entry = [...before.toString("utf8").matchAll(CMD_ENTRY)].at(-1)?.[2];
    if (!entry || resolve(prefix, entry.replaceAll("\\", "/")).toLowerCase() !== scriptPath.toLowerCase()) return [];
    return [{ path, before, after: windowsBrainCmd(entry) }];
  });
}

/**
 * Why a load must not go on, or null. The brain.cmd of a first install is npm's own, and it may have cut
 * the line of this very call, --dry-run included. It is renewed at its first use.
 */
export function oldLauncherProblem({ platform = process.platform, scriptPath, dryRun }) {
  let renewed;
  try { renewed = platform === "win32" && replaceLaunchers(planOwnLaunchers(scriptPath), { platform }); }
  catch { renewed = "no"; }
  if (!renewed || dryRun) return null;
  return "Nothing was loaded. The start file brain.cmd on this PC is an older one that can lose words of a line.\n" +
    (renewed === true ? "      It is renewed now. Run the same line again."
      : "      Windows did not let it be renewed. Close other programs that use Brain, then run the same line again.");
}

export function activateWindowsCurrentLaunchers(options) {
  const replacements = planWindowsCurrentLaunchers(options);
  if (replacements.length) replaceLaunchers(replacements, options);
  else renewBesideUpdate(options);
}

/**
 * An owner of the Windows Setup has no brain.cmd in FinancialBrain, so the update finds nothing to switch.
 * The brain.cmd that npm wrote beside the new tools is renewed here all the same. Left as it was, the first
 * load after the update stopped to renew it, and the owner had to type that line twice.
 * If Windows does not let it be renewed now, the update is complete all the same: npm's file is whole and
 * works as before, and that first load renews it and says so (oldLauncherProblem).
 */
function renewBesideUpdate({ platform, localAppData, scriptPath, version }) {
  try {
    if (platform !== "win32" || !localAppData || !isAbsolute(localAppData) || !VERSION.test(version)) return;
    const folder = dirname(dirname(dirname(scriptPath)));
    if (dirname(folder).toLowerCase() !== realpathSync(localAppData).toLowerCase() ||
        basename(folder).toLowerCase() !== `financialbrain-v${version}`) return;
    replaceLaunchers(planOwnLaunchers(scriptPath), { platform });
  } catch { /* The first load does it. */ }
}

function replaceLaunchers(replacements, options) {
  // Every launcher remains callable across an interrupted update. A retry can
  // finish a partial switch because both packages and both target forms exist.
  for (const { path, before, after } of replacements) {
    if (before.equals(after)) continue;
    const stage = `${path}.${randomUUID()}.tmp`;
    writeFileSync(stage, after, { flag: "wx", mode: 0o700 });
    try {
      replaceFileWithRetrySync(stage, path, { platform: options.platform, revalidate() {
        requireCanonical(dirname(path));
        if (!readLauncher(path).equals(before)) throw new Error("Windows Brain launcher changed during update");
      } });
    } finally {
      if (exists(stage)) unlinkSync(stage);
    }
  }
  for (const { path, after } of replacements) {
    if (!readLauncher(path).equals(after)) throw new Error("Windows Brain launcher readback failed");
  }
  return replacements.some(({ before, after }) => !before.equals(after));
}
