import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCliCommands } from "../../operations/cli-guidance.mjs";

/**
 * Paste the command that ends a printed text into the owner's shell: Windows PowerShell 5.1, or sh.
 * A program that only shows its words stands in for brain.mjs. Returns the words it received.
 */
export function pastedWords(printed, command) {
  const windows = process.platform === "win32", folder = mkdtempSync(join(tmpdir(), "pasted-line-"));
  try {
    const program = join(folder, "words.mjs"), shown = renderCliCommands(`brain ${command}`);
    writeFileSync(program, "console.log(JSON.stringify(process.argv.slice(2)));");
    const at = printed.lastIndexOf(shown);
    if (at < 0) throw new Error(`"${shown}" is not in: ${printed}`);
    const line = `${windows ? "& " : ""}'${process.execPath}' '${program}' ${command}${printed.slice(at + shown.length)}`;
    const script = join(folder, windows ? "line.ps1" : "line.sh");
    writeFileSync(script, (windows ? "﻿" : "") + line);
    const run = windows
      ? spawnSync(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], { encoding: "utf8" })
      : spawnSync("/bin/sh", [script], { encoding: "utf8" });
    if (run.status !== 0 || !run.stdout.startsWith("[")) throw new Error(`the shell refuses this line: ${line}\n${run.stderr}`);
    return JSON.parse(run.stdout);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
