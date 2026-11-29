import { spawn } from "node:child_process";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { StringDecoder } from "node:string_decoder";

const DURATION = String.raw`(?:\d+ minutes?(?: and \d+ seconds?)?|\d+ seconds?)`;
const PROMPT = new RegExp(
  String.raw`To authorize Wrangler, please visit:\s+(https:\/\/[^\s]+)\s+and enter the code:\s+([A-Z0-9-]{4,32})\s+You have (${DURATION}) to approve this request\.`,
);
const EXPIRY = /Device code expired before the request was approved\.|Device authorization timed out after \d/;

function openVerificationPage(url, { platformName, environment }) {
  const systemRoot = environment.SystemRoot || environment.SYSTEMROOT || environment.WINDIR;
  const command = platformName === "win32" ? (systemRoot ? join(systemRoot, "explorer.exe") : "explorer.exe")
    : platformName === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const child = spawn(command, [url], { env: environment, detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {}); // The owner already has the link for manual entry.
  child.unref();
}

export function runDeviceProcess(command, args, { onOutput, ...options }) {
  return new Promise(resolve => {
    const child = spawn(command, args, options);
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder("utf8");
      stream.on("data", chunk => onOutput(decoder.write(chunk), stream === child.stderr));
      stream.on("end", () => onOutput(decoder.end(), stream === child.stderr));
    }
    let error;
    child.once("error", caught => { error = caught; });
    child.once("close", (status, signal) => resolve({ status, signal, error }));
  });
}

export async function runCloudflareDeviceApproval({
  run, finish, write = console.log, now = Date.now, showProgress,
  openBrowser = openVerificationPage, browserOptions,
}) {
  const limit = 3;
  write("  Cloudflare sign-in · about 2 minutes");
  for (let attempt = 1; attempt <= limit; attempt++) {
    let stdout = "";
    let stderr = "";
    let promptShown = false;
    let expired = false;
    let timer;
    const onOutput = (chunk, diagnostic = false) => {
      const window = (diagnostic ? stderr : stdout) + chunk;
      if (diagnostic) stderr = window.slice(-4096);
      else stdout = window.slice(-4096);
      const clean = stripVTControlCharacters(window);
      if (EXPIRY.test(clean)) expired = true;
      if (diagnostic || promptShown) return;
      const match = PROMPT.exec(clean);
      if (!match) return;
      const [, link, code, duration] = match;
      let url;
      try { url = new URL(link); } catch { return; }
      if (url.origin !== "https://dash.cloudflare.com" || url.username || url.password ||
          url.search || url.hash || /[\x00-\x20\x7f]/.test(link)) return;
      promptShown = true;
      const started = now();
      write(`  Cloudflare approval · code ${code}\n  Open ${url.href} and enter this code. You have ${duration} to approve.\n  Code ${attempt} of ${limit}.`);
      if (showProgress) {
        const reportProgress = () => {
          const elapsed = Math.floor((now() - started) / 1000);
          write(`  Cloudflare approval · waiting for you to approve · ${elapsed}s elapsed · code valid for ${duration} from issuance`);
        };
        reportProgress();
        timer = setInterval(reportProgress, 15_000);
        timer.unref();
      }
      try { openBrowser(url.href, browserOptions); } catch { /* Manual entry remains available. */ }
    };
    let result;
    try { result = await run(onOutput); } finally { clearInterval(timer); }
    if (!expired || !promptShown || result?.status === 0 || result?.signal || result?.error || attempt === limit) {
      return finish(result?.status === 0 && !promptShown ? { status: 1 } : result);
    }
    write("  The Cloudflare code expired. Setup is requesting a fresh code.");
  }
}
