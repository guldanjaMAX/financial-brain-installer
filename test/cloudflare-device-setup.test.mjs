import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cloudflareOAuthChildEnvironment, cloudflareOAuthProfileName, withCloudflareOAuthSession } from "../operations/cloudflare-oauth-session.mjs";
import { cloudflareOAuthFailureMessage, cmdSetupInteractive, confirmCloudflareWorkersPaidAccount } from "../brain.mjs";
import { createTerminalInstallerSession } from "../operations/installer-session.mjs";

const profile = cloudflareOAuthProfileName("synthetic-device-install");
const accounts = [
  { id: "a".repeat(32), name: "First test account" },
  { id: "b".repeat(32), name: "Second test account" },
];
const success = (result, extra) => Response.json({ success: true, errors: [], result, ...extra });
const refusal = (status, code) => Response.json({ success: false, errors: [{ code }] }, { status });

function fixture({
  expiries = 0, count = 1, free = false, vectorizeRefused = false,
  missingAddress = false, r2Required = false, r2Refused = false, approvalMode,
  d1Status, accountsStatus, subdomainStatus, plainTextD1 = false,
  productSuffix, productResult, malformedAccount = false, malformedAddress = false,
  reservationConflict = false,
} = {}) {
  let attempts = 0;
  let clock = 0;
  let authorizedProfile;
  let label = missingAddress ? null : "test-account";
  let reservationAttempted = false;
  const lines = [];
  const opens = [];
  const choices = [];
  const requests = [];
  const plans = [];
  const actions = [];
  const commands = [];
  const token = "t".repeat(40);
  function fakeDeviceEndpoint() {
    const code = String(++attempts).padStart(4, "0");
    return { code: `TEST-${code}`, lifetime: 73, approved: attempts > expiries };
  }

  const oauthOptions = {
    profile,
    reauthorize: true,
    registrationContext: "setup",
    approvalMode,
    r2Required,
    showApprovalProgress: true,
    platformName: "linux",
    now: () => clock,
    writeLine: line => lines.push(line),
    openBrowserImpl: url => opens.push(url),
    processRunner(_command, args, options) {
      if (args.includes("--device")) {
        authorizedProfile = args[args.indexOf("login") - 1];
        commands.push(args);
        const grant = fakeDeviceEndpoint();
        const notice = `To authorize Wrangler, please visit:\n\n  https://dash.cloudflare.com/device\n\nand enter the code:\n\n  ${grant.code}\n\nYou have 1 minute and 13 seconds to approve this request.\n`;
        options.onOutput(notice.slice(0, 63));
        options.onOutput(notice.slice(63));
        if (!grant.approved) {
          clock += grant.lifetime * 1000;
          options.onOutput("Device authorization timed out after 1 minute and 13 seconds.");
        }
        return { status: grant.approved ? 0 : 1 };
      }
      if (args.includes("create")) {
        authorizedProfile = args[3];
        commands.push(args);
        return { status: 0 };
      }
      if (args.includes("keyring")) return { status: 0 };
      assert.ok(args.includes("token") && args.includes(authorizedProfile));
      return { status: 0, stdout: Buffer.from(JSON.stringify({ type: "oauth", token })) };
    },
    async fetchImpl(url, request) {
      assert.ok(request.headers.Authorization === `Bearer ${token}`);
      const path = url.pathname.replace("/client/v4", "");
      requests.push([request.method, path]);
      if (path === "/accounts") {
        if (accountsStatus) return refusal(accountsStatus, 10000);
        return success(accounts.slice(0, count), { result_info: { page: 1, count, total_count: count, total_pages: 1 } });
      }
      const selected = accounts[count - 1];
      const root = `/accounts/${selected.id}`;
      assert.ok(path.startsWith(root));
      if (path === root) return success(malformedAccount ? null : selected);
      if (path.endsWith("/workers/subdomain")) {
        if (subdomainStatus) return refusal(subdomainStatus, 10000);
        if (malformedAddress) return success({});
        if (reservationConflict && request.method === "PUT") {
          reservationAttempted = true;
          return refusal(409, 10031);
        }
        if (reservationAttempted) return refusal(403, 10000);
        if (request.method === "PUT") label = JSON.parse(request.body).subdomain;
        return label ? success({ subdomain: label }) : refusal(404, 10007);
      }
      if (path.endsWith("/vectorize/v2/indexes") && vectorizeRefused) return refusal(403, 10000);
      if (path.endsWith("/d1/database") && d1Status) {
        return plainTextD1 ? new Response("Unauthorized", { status: d1Status }) : refusal(d1Status, 10000);
      }
      if (path.endsWith("/r2/buckets") && r2Refused) return refusal(403, 10000);
      if (productSuffix && path.endsWith(productSuffix)) return success(productResult);
      return success([]);
    },
    prompt(request) {
      choices.push(request.accounts.length);
      return accounts[1].id;
    },
    beforeProductPreflight(account) {
      plans.push(account.id);
      return confirmCloudflareWorkersPaidAccount(account, {
        interactive: true, write() {}, openBrowserImpl: () => true,
        askFn: async () => free ? "FREE" : "PAID",
      });
    },
    action: session => actions.push(session.account.id),
  };
  const run = () => withCloudflareOAuthSession(oauthOptions);
  return { run, oauthOptions, lines, opens, choices, requests, plans, actions, commands, attempts: () => attempts };
}

test("setup defaults to named device sign-in and shows the delivered expiry", async () => {
  const f = fixture();
  await f.run();
  assert.equal(f.attempts(), 1);
  assert.ok(f.commands[0].includes(profile));
  assert.ok(f.commands[0].includes("login"));
  assert.ok(f.commands[0].includes("--no-browser"));
  assert.ok(!f.commands[0].some(arg => /^--callback|^--browser$/.test(arg)));
  assert.deepEqual(f.commands[0].slice(f.commands[0].indexOf("--scopes") + 1, -1), [
    "account:read", "user:read", "workers:write", "workers_scripts:write", "d1:write", "ai:write",
  ]);
  assert.ok(f.lines.some(line => line.includes("TEST-0001") && line.includes("https://dash.cloudflare.com/device") && line.includes("1 minute and 13 seconds")));
  assert.deepEqual(f.opens, ["https://dash.cloudflare.com/device"]);
  assert.deepEqual(f.choices, []);
  assert.deepEqual(f.plans, [accounts[0].id]);
  assert.deepEqual(f.actions, [accounts[0].id]);
});

test("an expired code is replaced once in the same setup", async () => {
  const f = fixture({ expiries: 1 });
  await f.run();
  assert.equal(f.attempts(), 2);
  assert.ok(f.lines.some(line => line.includes("TEST-0002")));
  assert.deepEqual(f.actions, [accounts[0].id]);
});

test("quick device approval shows one elapsed line immediately after the prompt", async () => {
  const f = fixture();
  await f.run();
  const prompt = f.lines.findIndex(line => line.includes("Code 1 of 3."));
  assert.ok(prompt >= 0);
  assert.match(f.lines[prompt + 1] ?? "", /waiting for you to approve.*0s elapsed/);
  assert.equal(f.lines.filter(line => /elapsed/.test(line)).length, 1);
  assert.ok(f.lines.some(line => line.includes("about 2 minutes")));
});

test("three expired codes stop before account access", async () => {
  const f = fixture({ expiries: 3 });
  await assert.rejects(f.run(), { code: "CLOUDFLARE_OAUTH_REAUTH_REQUIRED" });
  assert.equal(f.attempts(), 3);
  assert.deepEqual(f.requests, []);
});

test("Vectorize refusal stops before an unregistered address can be created", async () => {
  const f = fixture({ missingAddress: true, vectorizeRefused: true });
  await assert.rejects(f.run(), error => {
    const line = cloudflareOAuthFailureMessage(error, { browserOnly: true });
    return error.requiredSurface === "vectorize" && /Vectorize.*Nothing was created/.test(line);
  });
  assert.ok(f.requests.some(([, path]) => path.endsWith("/vectorize/v2/indexes")));
  assert.ok(f.requests.every(([method]) => method === "GET"));
  assert.deepEqual(f.actions, []);
});

test("all required reads finish before the first write, with R2 conditional", async () => {
  const f = fixture({ missingAddress: true, r2Required: true });
  await f.run();
  const firstWrite = f.requests.findIndex(([method]) => method === "PUT");
  assert.ok(firstWrite > 0);
  for (const suffix of ["/d1/database", "/vectorize/v2/indexes", "/r2/buckets", "/workers/scripts", "/workers/subdomain"]) {
    assert.ok(f.requests.slice(0, firstWrite).some(([method, path]) => method === "GET" && path.endsWith(suffix)), suffix);
  }
  assert.deepEqual(f.actions, [accounts[0].id]);
  const withoutR2 = fixture();
  await withoutR2.run();
  assert.ok(!withoutR2.requests.some(([, path]) => path.endsWith("/r2/buckets")));
});

for (const status of [401, 503]) {
  test(`D1 HTTP ${status} names the failed check after approval and stops before writes`, async () => {
    const f = fixture({ d1Status: status, missingAddress: true });
    await assert.rejects(f.run(), error => {
      assert.equal(error.requiredSurface, "d1", "retain the failed D1 surface");
      const line = cloudflareOAuthFailureMessage(error, { browserOnly: true });
      assert.match(line, /D1 databases.*Nothing was created/);
      assert.match(line, status === 401 ? /selected account/ : /retry.*Cloudflare/i);
      assert.doesNotMatch(line, /sign-in did not finish|complete the Cloudflare page/i);
      return true;
    });
    assert.deepEqual(f.plans, [accounts[0].id]);
    assert.ok(f.requests.every(([method]) => method === "GET"));
    assert.deepEqual(f.actions, []);
  });
}

for (const [surface, options, message] of [
  ["accounts", { accountsStatus: 401 }, /account list.*Nothing was created/],
  ["workers_subdomain", { subdomainStatus: 503 }, /workers.dev address.*Provisioning did not start/],
]) {
  test(`setup names the failed ${surface} check with accurate write guidance`, async () => {
    const f = fixture(options);
    await assert.rejects(f.run(), error =>
      error.requiredSurface === surface &&
      message.test(cloudflareOAuthFailureMessage(error, { browserOnly: true })));
    assert.ok(f.requests.every(([method]) => method === "GET"));
    assert.deepEqual(f.actions, []);
  });
}

for (const [surface, suffix] of [
  ["workers", "/workers/scripts"], ["d1", "/d1/database"],
  ["vectorize", "/vectorize/v2/indexes"], ["workers_ai", "/ai/models/search"],
]) {
  test(`malformed ${surface} results stop before address lookup and PUT`, async () => {
    for (const result of [null, {}, "unexpected"]) {
      const f = fixture({ missingAddress: true, productSuffix: suffix, productResult: result });
      await assert.rejects(f.run(), { code: "CLOUDFLARE_OAUTH_RESPONSE_INVALID", requiredSurface: surface });
      assert.ok(f.requests.every(([method, path]) => method === "GET" && !path.endsWith("/workers/subdomain")));
      assert.deepEqual(f.actions, []);
    }
  });
}

test("empty product arrays allow setup to reserve the address", async () => {
  const f = fixture({ missingAddress: true });
  await f.run();
  assert.equal(f.requests.filter(([method]) => method === "PUT").length, 1);
  assert.deepEqual(f.actions, [accounts[0].id]);
});

for (const [status, code, guidance] of [
  [401, "CLOUDFLARE_OAUTH_REAUTH_REQUIRED", /verify the approval/],
  [403, "CLOUDFLARE_OAUTH_SCOPE_MISSING", /check that permission/],
  [503, "CLOUDFLARE_OAUTH_RESPONSE_INVALID", /retry when Cloudflare is responding/i],
]) {
  test(`plain-text D1 HTTP ${status} gives the appropriate guidance`, async () => {
    const f = fixture({ missingAddress: true, d1Status: status, plainTextD1: true });
    await assert.rejects(f.run(), error => {
      assert.equal(error.code, code);
      assert.equal(error.requiredSurface, "d1");
      const line = cloudflareOAuthFailureMessage(error, { browserOnly: true });
      assert.match(line, guidance);
      assert.doesNotMatch(line, /Unauthorized/);
      return true;
    });
    assert.ok(f.requests.every(([method]) => method === "GET"));
  });
}

test("address scope refusal after a conflicting reservation reports unverified address", async () => {
  const f = fixture({ missingAddress: true, reservationConflict: true });
  await assert.rejects(f.run(), error => {
    assert.equal(error.code, "CLOUDFLARE_OAUTH_SCOPE_MISSING");
    assert.equal(error.requiredSurface, "workers_subdomain");
    const line = cloudflareOAuthFailureMessage(error, { browserOnly: true });
    assert.match(line, /Provisioning stopped.*web address is not verified/);
    assert.doesNotMatch(line, /Nothing was created/);
    return true;
  });
  assert.deepEqual(f.requests.filter(([, path]) => path.endsWith("/workers/subdomain")).map(([method]) => method),
    ["GET", "PUT", "GET"]);
});

test("address scope refusal on the first read confirms nothing was created", async () => {
  const f = fixture({ subdomainStatus: 403 });
  await assert.rejects(f.run(), error => {
    assert.match(cloudflareOAuthFailureMessage(error, { browserOnly: true }), /workers.dev address.*Nothing was created/);
    return true;
  });
  assert.ok(f.requests.every(([method]) => method === "GET"));
});

for (const [surface, options, message] of [
  ["account", { malformedAccount: true }, /verify account details/],
  ["workers_subdomain", { malformedAddress: true }, /verify the account's workers.dev address/],
]) {
  test(`malformed ${surface} readback names the failed check`, async () => {
    const f = fixture(options);
    await assert.rejects(f.run(), error => {
      assert.equal(error.requiredSurface, surface);
      assert.match(cloudflareOAuthFailureMessage(error, { browserOnly: true }), message);
      return true;
    });
    assert.ok(f.requests.every(([method]) => method === "GET"));
  });
}

test("unregistered address outside setup keeps its specialized guidance", async () => {
  const f = fixture({ missingAddress: true });
  f.oauthOptions.registrationContext = undefined;
  await assert.rejects(f.run(), error => {
    assert.equal(error.code, "CLOUDFLARE_WORKERS_SUBDOMAIN_UNREGISTERED");
    assert.match(cloudflareOAuthFailureMessage(error, { browserOnly: true }), /no workers.dev subdomain registered yet/);
    return true;
  });
  assert.ok(f.requests.every(([method]) => method === "GET"));
});

test("architecture describes device codes in the ordered setup flow", () => {
  const architecture = readFileSync(new URL("../docs/ARCHITECTURE.md", import.meta.url), "utf8");
  assert.ok(/Setup replaces expired device codes\s+up to twice/.test(architecture));
});

test("two accounts ask once and check Paid for the chosen account", async () => {
  const f = fixture({ count: 2 });
  await f.run();
  assert.deepEqual(f.choices, [2]);
  assert.deepEqual(f.plans, [accounts[1].id]);
  assert.deepEqual(f.actions, [accounts[1].id]);
});

test("a Free plan stops setup before creation", async () => {
  const f = fixture({ free: true, missingAddress: true });
  await assert.rejects(f.run(), /Workers Paid.*Nothing was created/);
  assert.ok(f.requests.every(([method]) => method === "GET"));
  assert.deepEqual(f.actions, []);
});

test("R2 refusal names the missing bucket access before any write", async () => {
  const f = fixture({ r2Required: true, r2Refused: true, missingAddress: true });
  await assert.rejects(f.run(), error =>
    /R2 buckets.*Nothing was created/.test(cloudflareOAuthFailureMessage(error, { browserOnly: true })));
  assert.ok(f.requests.every(([method]) => method === "GET"));
  assert.deepEqual(f.actions, []);
});

test("the explicit callback fallback still probes before provisioning", async () => {
  const f = fixture({ approvalMode: "callback", vectorizeRefused: true, missingAddress: true });
  await assert.rejects(f.run(), { requiredSurface: "vectorize" });
  assert.equal(f.attempts(), 0);
  assert.ok(f.commands[0].includes("--callback-host"));
  assert.ok(f.requests.every(([method]) => method === "GET"));
});

test("unattended setup selects token recovery only for an existing token install", async t => {
  const directory = mkdtempSync(join(tmpdir(), "fb-setup-resume-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const target = join(directory, "brain.manifest.json");
  const accountId = "a".repeat(32);
  const preflight = new Error("fixture reached local preflight");
  const paths = [];
  const options = {
    flags: {},
    interactive: false,
    environment: { CLOUDFLARE_API_TOKEN: Buffer.from([65]).toString() },
    localPreflight: async ({ tokenPath }) => {
      paths.push(tokenPath);
      throw preflight;
    },
  };
  await assert.rejects(cmdSetupInteractive(target, options), /owner-approved browser sign-in/);
  assert.deepEqual(paths, []);
  writeFileSync(target, JSON.stringify({
    infrastructure: { cloudflare: { account_id: accountId } },
  }));
  await assert.rejects(cmdSetupInteractive(target, options), error => error === preflight);
  assert.deepEqual(paths, [true]);
});

test("guided setup uses a device code and a numbered pick before any provisioning", async () => {
  const f = fixture({ count: 2, vectorizeRefused: true, missingAddress: true });
  const directory = mkdtempSync(join(tmpdir(), "fb-device-setup-"));
  const questions = [];
  try {
    await assert.rejects(cmdSetupInteractive(join(directory, "brain.manifest.json"), {
      flags: {},
      interactive: true,
      environment: {},
      localPreflight: async () => [],
      openBrowserImpl: () => true,
      oauthOptions: {
        platformName: f.oauthOptions.platformName,
        processRunner: f.oauthOptions.processRunner,
        fetchImpl: f.oauthOptions.fetchImpl,
        openBrowserImpl: f.oauthOptions.openBrowserImpl,
        writeLine: f.oauthOptions.writeLine,
      },
      askFn: async question => {
        questions.push(question);
        return questions.length === 1 ? "2" : "PAID";
      },
    }), /Vectorize.*Nothing was created/);
    assert.equal(f.attempts(), 1);
    assert.equal(questions.length, 2);
    assert.match(questions[1], /Second test account.*Type PAID/);
    assert.ok(f.requests.every(([method]) => method === "GET"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const plan of ["free", "paid", "unknown"]) {
  test(`fresh installer sign-in shares ${plan} before the existing plan question and in preflight`, async t => {
    const directory = mkdtempSync(join(tmpdir(), "fb-plan-signin-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const events = [], warnings = [];
    let review, receipt;
    const session = createTerminalInstallerSession({
      terminal: { isTTY: true }, output: { isTTY: true },
      askSetup(key, context) {
        events.push(key);
        if (key === "cloudflare.account") return { action: "submit", value: context.choices[0].id };
        assert.equal(key, "cloudflare.paid");
        return { action: "paid", value: true };
      },
    });
    t.after(() => session.close());
    t.mock.method(console, "warn", line => warnings.push(line));
    t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected global fetch"); });
    const f = fixture({ missingAddress: true });
    const token = "t".repeat(40);
    const fetchImpl = async (url, init) => {
      const target = new URL(url);
      if (!target.pathname.includes("/workers/scripts/fb-plancheck-")) {
        return f.oauthOptions.fetchImpl(target, init);
      }
      assert.ok(init.headers.Authorization === "Bearer " + token);
      assert.equal(f.requests.at(-1)[1], `/accounts/${accounts[0].id}/workers/subdomain`);
      events.push(init.method);
      if (init.method === "PUT") return plan === "free" ? refusal(400, 100328) : success({});
      if (init.method === "DELETE") return plan === "unknown" ? refusal(403, 10000) : success(null);
      return refusal(404, 10007);
    };
    await cmdSetupInteractive(join(directory, "brain.manifest.json"), {
      installerSession: session, installerBinding: { revision: 1, digest: "a".repeat(64) },
      flags: { "cloudflare-callback": true, name: "Fixture", slug: "fixture" },
      folderSelection: { mode: "skip" }, ocr: false, environment: {}, localPreflight: async () => [],
      // Exercise real account selection and preflight with a synthetic in-memory profile.
      withOAuthSession: options => withCloudflareOAuthSession({
        ...options, reauthorize: false, readOnlyExistingProfile: true,
        action: session => { receipt = session.preflight; return options.action(session); },
      }),
      oauthOptions: {
        ...f.oauthOptions, fetchImpl,
        processRunner: () => ({ status: 0, stdout: Buffer.from(JSON.stringify({ type: "oauth", token })) }),
      },
      reviewWorkersPlan(account, status) {
        assert.equal(account.id, accounts[0].id);
        events.push("review");
        review = status;
      },
      authorizeCreation() { events.push("approve"); },
      cmdSetup() { events.push("setup"); },
    });
    const methods = plan === "free" ? ["PUT"] : plan === "paid" ? ["PUT", "DELETE", "GET"] : ["PUT", "DELETE"];
    assert.deepEqual(events, ["cloudflare.account", ...methods, "review", "cloudflare.paid", "approve", "setup"]);
    assert.equal(review.workersPlan, plan);
    assert.equal(receipt.workersPlan, plan);
    assert.doesNotMatch(JSON.stringify([review, receipt, warnings]), new RegExp(token));
    if (plan === "unknown") {
      assert.equal(receipt.workersPlanCleanup.supportCode, "CLOUDFLARE_PLAN_CHECK_CLEANUP");
      assert.deepEqual(review.workersPlanCleanup, receipt.workersPlanCleanup);
      assert.ok(warnings[0].includes(receipt.workersPlanCleanup.worker));
    } else assert.equal(receipt.workersPlanCleanup, undefined);
  });
}

test("pinned Wrangler uses its device endpoints and saves to the named slot", () => {
  const launcher = new URL("../operations/wrangler-named-device.mjs", import.meta.url).href;
  const directory = mkdtempSync(join(tmpdir(), "fb-device-wrangler-"));
  try {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { compileFunction } from "node:vm";
    import { runNamedDeviceLogin } from ${JSON.stringify(launcher)};
    const profile = ${JSON.stringify(profile)};
    const pending = [];
    await runNamedDeviceLogin(profile, ["login", "--device", "--no-browser", "--scopes", "account:read"], {
      compile(source, params, options) {
        const testEndpoint = \`
          const { MockAgent, setGlobalDispatcher } = require_undici();
          const mock = new MockAgent();
          mock.disableNetConnect();
          setGlobalDispatcher(mock);
          const endpoint = mock.get("https://dash.cloudflare.com");
          endpoint.intercept({ path: "/", method: "GET" }).reply(200, "");
          endpoint.intercept({
            path: "/oauth2/device/auth", method: "POST",
            body: body => new URLSearchParams(body).get("scope") === "account:read offline_access",
          }).reply(200, {
            device_code: "synthetic",
            user_code: "TEST-0123",
            verification_uri: "https://dash.cloudflare.com/device",
            expires_in: 73,
          });
          endpoint.intercept({
            path: "/oauth2/token", method: "POST",
            body: body => new URLSearchParams(body).get("device_code") === "synthetic",
          }).reply(200, { access_token: "t".repeat(40), expires_in: 3600, scope: "account:read" });
          return main(cliArgs).then(() => mock.assertNoPendingInterceptors()).finally(() => mock.close());
        \`;
        const run = compileFunction(
          source.replace("getStorage(props.profile).write({", "observeStorage(props.profile, {")
            .replace("return main(cliArgs);", testEndpoint),
          [...params, "observeStorage"],
          options,
        );
        return (...args) => run(...args, (name, value) => pending.push([name, Boolean(value.oauth_token)]));
      },
    });
    assert.deepEqual(pending, [[profile, true]]);
    `], {
      cwd: directory,
      env: {
        ...cloudflareOAuthChildEnvironment(),
        HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
        XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
        WRANGLER_WRITE_LOGS: "false",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_SEND_ERROR_REPORTS: "false",
      },
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /TEST-0123[\s\S]*1 minute and 13 seconds/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
