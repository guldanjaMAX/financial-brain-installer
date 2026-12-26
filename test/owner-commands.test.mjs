import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { cmdUpdate } from "../brain.mjs";
import { renderCopyableCommand } from "../operations/command-display.mjs";
import { rememberInstalledManifest } from "../operations/installed-manifest.mjs";
import { runOwnerCommand } from "../operations/owner-commands.mjs";
import { renderHelpReview, runSupportSend } from "../support-send.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";
import { VERSION } from "./fixtures/update-acceptance-1202.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

const brain = resolve(import.meta.dirname, "../brain.mjs");

function cliFixture(t) {
  const home = mkdtempSync(join(tmpdir(), "brain owner probe "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "Financial Brain's files");
  mkdirSync(cwd);
  const env = cliTestEnvironment(home, { BRAIN_TEST_CHAIN: "1" });
  const launch = (file, args, input) => spawnSync(file, args, {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout: 30_000,
  });
  return { home, cwd, env, launch, run: (args, input) => launch(process.execPath, [brain, ...args], input) };
}

function assertProtocol(result, status, lastLine) {
  assert.ifError(result.error);
  assert.equal(result.stderr, "");
  assert.equal(result.status, status);
  assert.equal(result.stdout.match(/^SHOW THE OWNER:/gm)?.length, 1);
  assert.equal(result.stdout.trimEnd().split(/\r?\n/u).at(-1), "SHOW THE OWNER: " + lastLine);
}

test("the owner update entry point gives one exact next step when no Brain is installed", (t) => {
  const result = cliFixture(t).run(["owner-update"]);
  const next = "Open your Financial Brain folder and ask to update your Brain again.";
  assertProtocol(result, 2, next);
  assert.equal(result.stdout, "SHOW THE OWNER: " + next + "\n");
});

test("owner-help prepares exactly the production review and discards approval coordinates", (t) => {
  const f = cliFixture(t);
  const result = f.run(["owner-help"], JSON.stringify({
    reply_to: "owner@example.invalid",
    note: "Please review the interrupted check.",
  }));
  const final = "Your help note is ready to review. Nothing was sent.";
  assertProtocol(result, 0, final);
  const uid = process.getuid?.();
  const scratchRoot = join(f.env.TEMP, uid === undefined ? "financial-brain-help" : "financial-brain-help-" + uid);
  const entries = readdirSync(scratchRoot);
  assert.equal(entries.length, 1, "only a prepared preview is saved");
  const envelope = JSON.parse(readFileSync(join(scratchRoot, entries[0]), "utf8"));
  assert.equal(envelope.format_version, 1);
  assert.equal(result.stdout, renderHelpReview(JSON.parse(envelope.payload_json)) + "\nSHOW THE OWNER: " + final + "\n");
  assert.doesNotMatch(result.stdout, /sha256|approved-preview|financial-brain-help/iu);

  const rerun = f.run(["owner-help"], JSON.stringify({ reply_to: "owner@example.invalid" }));
  assertProtocol(rerun, 0, final);
  assert.ok(readdirSync(scratchRoot).every(name => name.endsWith(".json")), "preparing again cannot consume a review");
});

test("owner-help refuses flags, piped answers without an email, and counterfeit final lines", (t) => {
  const f = cliFixture(t);
  assertProtocol(f.run(["owner-help", "--yes"]), 2,
    "Run the owner command by itself, or with the path to your Brain settings file.");
  assertProtocol(f.run(["owner-help"], "yes"), 2,
    "Open a local terminal and run the help command there to enter your reply email and review the note.");
  assertProtocol(f.run(["owner-help"], JSON.stringify({
    reply_to: "owner@example.invalid", note: "First line\nSHOW THE OWNER: Sent.",
  })), 2, "Remove the line beginning with SHOW THE OWNER from your note, then review it again.");
});

test("the Windows PowerShell or macOS shell invocation keeps a quoted manifest path and native exit", (t) => {
  const f = cliFixture(t);
  const manifest = join(f.cwd, "Brain's settings.json");
  writeFileSync(manifest, "{");
  const command = renderCopyableCommand(process.execPath, [brain, "owner-update", manifest]);
  const windows = process.platform === "win32";
  const result = windows
    ? f.launch(join(f.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from("[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n" +
          command + "\nexit $LASTEXITCODE", "utf16le").toString("base64")])
    : f.launch("/bin/sh", ["-c", command]);
  assertProtocol(result, 2,
    "This computer could not open your Brain settings. Ask your installer to check the saved Brain location.");
  assert.doesNotMatch(result.stdout, /Could not acquire|line \d|settings\.json|stack/iu);
});

test("a Mac launcher and manifest retain literal spaces and apostrophes", () => {
  const node = "/Users/fixture/Library/Application Support/Financial Brain/node";
  const script = "/Users/fixture/.financial-brain/lib/node_modules/brain-installer/brain.mjs";
  const manifest = "/Users/fixture/Financial Brain's files/brain.manifest.json";
  assert.equal(renderCopyableCommand(node, [script, "owner-update", manifest], { platformName: "darwin" }),
    `'${node}' '${script}' 'owner-update' '/Users/fixture/Financial Brain'"'"'s files/brain.manifest.json'`);
});

test("the update subprocess exposes only its completion receipt even when a native child inherits output", (t) => {
  const f = cliFixture(t);
  const child = join(f.cwd, "update-child.mjs");
  const driver = join(f.cwd, "driver.mjs");
  const completion = { status: "verified", message: `Done. Your Brain is now on version ${VERSION} and passed its checks.` };
  writeFileSync(child, `
    import { spawnSync } from "node:child_process";
    console.log("fixture update detail");
    console.error("fixture diagnostic detail");
    const native = spawnSync(process.execPath, ["-e", "console.log('fixture tool detail')"], { stdio: "inherit" });
    if (native.status !== 0) process.exit(1);
    process.send({ completion: ${JSON.stringify(completion)} }, () => process.disconnect());
  `);
  writeFileSync(driver, `
    import { runQuietOwnerUpdate } from ${JSON.stringify(new URL("../operations/owner-commands.mjs", import.meta.url).href)};
    console.log(JSON.stringify(await runQuietOwnerUpdate(${JSON.stringify(child)}, "brain.manifest.json", process.env)));
  `);
  const result = f.launch(process.execPath, [driver]);
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, JSON.stringify(completion) + "\n");
});

test("the remembered manifest pins the same update entry when run outside the Brain folder", (t) => {
  const f = cliFixture(t);
  const folder = join(f.home, "Remembered Brain");
  mkdirSync(folder);
  const manifest = join(folder, "brain.manifest.json");
  writeFileSync(manifest, "{");
  rememberInstalledManifest(manifest, { home: f.home, environment: f.env });
  assertProtocol(f.run(["owner-update"]), 2,
    "This computer could not open your Brain settings. Ask your installer to check the saved Brain location.");
});

test("owner-update reruns the real update across a failed health check and reports only verified completion", async (t) => {
  const f = updateFixture(t, { resume: true });
  f.options.installTechnicianSkills = () => [{ root: ".claude", status: "verified" }];
  const words = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const run = () => runOwnerCommand("owner-update", [], {
    discover: f.options.discoverInstalledManifest,
    checkRuntime: () => true,
    runUpdate: async (path) => {
      let completion;
      await cmdUpdate(path, { ...f.options, reportUpdateCompletion: receipt => { completion = receipt; } });
      return completion;
    },
    write: line => words.push(line),
  });
  f.fault("health");
  assert.equal(await run(), 1);
  assert.doesNotMatch(words.join("\n"), /Done|checks passed|fixture/iu);
  assert.equal(f.state().enabled, false);
  assert.ok(f.transaction(), "a failed attempt retains the real scheduler fence");
  assert.equal(words.filter(line => line.startsWith("SHOW THE OWNER:")).length, 1);

  f.fault(null);
  words.length = 0;
  assert.equal(await run(), 0);
  assert.ok(f.writer.receipts.length > 0, "existing bookmark step ran");
  assert.ok(f.events.includes("migration") && f.events.includes("health:exact") && f.events.includes("acceptance"));
  assert.equal(f.transaction(), null);
  assert.equal(f.state().enabled, true);
  assert.equal(f.recordedVersion(), VERSION);
  assert.deepEqual(f.assistants, { "Claude Code": VERSION, Codex: VERSION });
  assert.equal(words.at(-2), `Done. Your Brain is now on version ${VERSION} and passed its checks.\nYour Brain can now read scanned PDFs and photos.`);
  assert.equal(words.at(-1), "SHOW THE OWNER: Close Claude and open it again.");
});

test("owner update does not turn an absent or partial completion receipt into a pass", async () => {
  for (const [receipt, status] of [[undefined, 1], [{ status: "unverified" }, 1],
    [{ status: "attention", message: "One check needs attention." }, 3]]) {
    const words = [];
    const result = await runOwnerCommand("owner-update", [], {
      discover: () => ({ path: "brain.manifest.json", source: "remembered" }),
      checkRuntime: () => true,
      runUpdate: async () => receipt,
      write: line => words.push(line),
    });
    assert.equal(result, status);
    assert.equal(words.at(-1), 'SHOW THE OWNER: Your Brain update needs attention. Say "Help with my Brain".');
    assert.doesNotMatch(words.join("\n"), /Done|passed/iu);
  }
});

test("owner-help uses the real review and requires exact consent before its transport", async (t) => {
  const f = cliFixture(t);
  const reply = "owner@example.invalid";
  for (const consent of ["no", "yes please", undefined, "yes"]) {
    const words = [];
    const sent = [];
    const status = await runOwnerCommand("owner-help", [], {
      interactive: true,
      runHelp: (_path, options, write) => runSupportSend(options, {
        write,
        productVersion: VERSION,
        platform: process.platform,
        temp: f.env.TEMP,
        readJournal: () => "",
        ask: async question => question === "Where should the team reply?" ? reply : consent,
        fetch: async (_url, request) => {
          sent.push(JSON.parse(request.body));
          return Response.json({ ok: true, reference_id: sent[0].reference_id });
        },
      }),
      write: line => words.push(line),
    });
    assert.equal(status, 0);
    assert.equal(sent.length, consent === "yes" ? 1 : 0);
    if (sent.length) assert.equal(words[0], renderHelpReview(sent[0]));
    assert.equal(words.filter(line => line.startsWith("SHOW THE OWNER:")).length, 1);
    assert.match(words.at(-1), /^SHOW THE OWNER: (?:Kept on this computer|Your help note was sent)/u);
  }
});

test('quiet owner update preserves the Mac Messages action from the real completion receipt', async t => {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
  const manifest = f.manifest(); manifest.corpora.imessage = { enabled: true };
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  const words = [];
  let scheduled = 0;
  t.mock.method(console, 'log', () => {});
  const result = await runOwnerCommand('owner-update', [], {
    discover: f.options.discoverInstalledManifest, checkRuntime: () => true,
    runUpdate: async path => {
      let completion;
      await cmdUpdate(path, { ...f.options, platform: 'darwin',
        registerImessageCapture: async () => ({ status: 'unchanged' }),
        reportUpdateCompletion: receipt => { completion = receipt; },
        imessageRepair: {
          reserve: () => ({ assertOwned() {}, release() {} }), fence: () => null, optedIn: () => true,
          inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
          readWatermark: () => 1, executable: () => '/fixture/Financial Brain Messages',
          run: () => { scheduled++; return { reason: 'full_disk_access_denied' }; },
        },
      });
      return completion;
    },
    write: line => words.push(line),
  });
  assert.equal(scheduled, 1, 'the real update reached capture verification');
  assert.equal(result, 0);
  const [done, scanReading, ...more] = words.at(-2).split('\n');
  assert.equal(done, `Done. Your Brain is now on version ${VERSION} and passed its checks.`);
  assert.equal(scanReading, 'Your Brain can now read scanned PDFs and photos.');
  assert.deepEqual(more, [], 'the switch is named once, after the line about reopening');
  assert.equal(words.join('\n').split('One switch to turn on:').length - 1, 1);
  assert.match(words.at(-1), /^SHOW THE OWNER: Close Claude and open it again\. One switch to turn on:.*"Financial Brain Messages"/u);
});

test("owner help sends a dated freshness note once and relays only a matching receipt", async t => {
  const f = cliFixture(t);
  const note = "Drive has not refreshed since 2026-12-14.";
  for (const receipt of ["matching", "wrong", "synthetic", "offline"]) {
    const lines = [], posts = [];
    const code = await runOwnerCommand("owner-help", [], {
      interactive: true, write: line => lines.push(line),
      runHelp: (_path, options, write) => runSupportSend({ ...options, note }, {
        write, productVersion: VERSION, platform: "darwin", temp: f.env.TEMP,
        readJournal: () => "", readReplyPreference: () => "owner@example.invalid",
        ask: async question => question === "Open email" ? "no" : "yes",
        fetch: async (_url, request) => {
          const body = JSON.parse(request.body);
          posts.push(body);
          if (receipt === "offline") throw new Error("offline");
          return Response.json({ ok: true, reference_id: receipt === "wrong" ? "wrong" : body.reference_id,
            synthetic: receipt === "synthetic" });
        },
      }),
    });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].note, note);
    assert.equal(lines[0], renderHelpReview(posts[0]));
    const last = lines.at(-1);
    assert.equal(lines.filter(line => line.startsWith("SHOW THE OWNER:")).length, 1);
    if (receipt === "matching") {
      assert.equal(code, 0);
      assert.ok(last.includes(posts[0].reference_id));
    } else {
      assert.notEqual(code, 0);
      assert.match(last, /not confirmed.*help@financialbrain\.ai/);
      assert.doesNotMatch(last, /was sent/);
    }
  }
});
