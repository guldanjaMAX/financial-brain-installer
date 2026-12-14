/**
 * The invite link is the first thing a client ever sees of their brain, and it
 * usually arrives as a text message. These assert the two surfaces that shapes:
 * the link preview a messaging app renders, and the page itself.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { createProductFixture } from "./product-contract-fixture.mjs";
import worker from "../src/index.js";
import { appPageHtml, brandOgSvg } from "../src/lib/app-page.js";
import { APP_JS } from "../src/lib/app-assets.js";

const ORIGIN = "https://brain.example.com";
const env = { BRAIN_NAME: "acme-brain", BRAIN_OWNER: "Dana Okonkwo" };
const meta = (html, prop) =>
  (html.match(new RegExp(`(?:property|name)="${prop}" content="([^"]*)"`)) || [])[1];

test("the preview card names the owner and says what the thing is", () => {
  const html = appPageHtml(env, ORIGIN);
  assert.equal(html.match(/<title>(.*?)<\/title>/)[1], "Dana Okonkwo's brain");
  assert.equal(meta(html, "og:title"), "Dana Okonkwo's brain");
  assert.equal(meta(html, "twitter:card"), "summary_large_image");
  // A description that only names the product tells a client nothing. It has
  // to say what it holds and what it does.
  for (const phrase of ["written, decided and been told", "answers with its sources", "face or fingerprint"]) {
    assert.ok(meta(html, "og:description").includes(phrase), phrase);
  }
  assert.equal(meta(html, "description"), meta(html, "og:description"));
});

test("preview URLs are absolute, because a scraper resolves them against nothing", () => {
  const html = appPageHtml(env, ORIGIN);
  assert.equal(meta(html, "og:image"), `${ORIGIN}/brand/og.svg`);
  assert.equal(meta(html, "og:url"), `${ORIGIN}/app`);
  assert.equal(meta(html, "twitter:image"), `${ORIGIN}/brand/og.svg`);
  assert.match(html, /<link rel="icon" href="data:image\/svg\+xml,/);
  assert.match(html, /<link rel="apple-touch-icon"/);
});

test("a name ending in s takes a bare apostrophe", () => {
  assert.match(appPageHtml({ ...env, BRAIN_OWNER: "Chris" }, ORIGIN), /<title>Chris' brain<\/title>/);
  assert.match(brandOgSvg({ BRAIN_OWNER: "Chris" }), /Chris' brain/);
});

test("no owner configured falls back to the brain name, never to a placeholder person", () => {
  const html = appPageHtml({ BRAIN_NAME: "acme-brain" }, ORIGIN);
  assert.equal(html.match(/<title>(.*?)<\/title>/)[1], "acme-brain");
  assert.ok(!/'s brain/.test(html.match(/<title>.*?<\/title>/)[0]));
});

test("an owner name cannot break out of an attribute or inject markup", () => {
  const html = appPageHtml({ ...env, BRAIN_OWNER: '"><script>alert(1)</script>' }, ORIGIN);
  assert.ok(!html.includes("<script>alert(1)</script>"), "raw script tag reached the document");
  assert.ok(html.includes("&lt;script&gt;"), "the name should appear escaped");
  const svg = brandOgSvg({ BRAIN_OWNER: '<script>x</script>' });
  assert.ok(!svg.includes("<script>"), "SVG is served as an image and must carry no markup either");
});

test("the preview image is public: a scraper holds no credential", async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/brand/og.svg`), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") || "", /image\/svg\+xml/);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  const body = await response.text();
  assert.ok(body.includes("Dana Okonkwo's brain"));
  assert.match(body, /viewBox="0 0 1200 630"/);
});

test("every public owner-surface path reaches its handler, not the key gate", async () => {
  // This exact bug has now been shipped twice in one day: a new public path is
  // added inside the owner-surface handler, but the router still matches "/app"
  // exactly, so the request falls through to the key gate and 401s. The page
  // renders and the assets do not, which looks like a broken app rather than a
  // routing mistake. Assert the whole public set, so the next path added is
  // caught here instead of by a client.
  for (const path of ["/app", "/brand/og.svg", "/app/assets/app.js", "/app/assets/app.css"]) {
    const response = await worker.fetch(new Request(ORIGIN + path), env);
    assert.notEqual(response.status, 401, `${path} must not be behind the key gate`);
    assert.equal(response.status, 200, `${path} should serve`);
  }
});

test("the app bundle is served with the right types and is cacheable", async () => {
  const js = await worker.fetch(new Request(`${ORIGIN}/app/assets/app.js`), env);
  assert.match(js.headers.get("Content-Type") || "", /text\/javascript/);
  assert.match(js.headers.get("Cache-Control") || "", /immutable/);
  assert.equal(js.headers.get("X-Content-Type-Options"), "nosniff");
  const css = await worker.fetch(new Request(`${ORIGIN}/app/assets/app.css`), env);
  assert.match(css.headers.get("Content-Type") || "", /text\/css/);
  // The shell must point at what is actually served, cache-busted per build.
  const html = appPageHtml(env, ORIGIN);
  assert.match(html, /\/app\/assets\/app\.js\?v=[0-9a-f]{12}/);
  assert.match(html, /\/app\/assets\/app\.css\?v=[0-9a-f]{12}/);
});

test("the shipped enrollment screen explains the passkey window before the owner click", () => {
  for (const phrase of [
    "Here is what happens next",
    "Create my owner passkey",
    "secure passkey window",
    "This verifies that you are the owner",
    "cannot see or store your passkey, Face ID, fingerprint, or device PIN",
    "choose Cancel",
    "Tap the button below",
    "No password is needed",
    "How this keeps you safe",
    "biometric data and device PIN never go to Financial Brain",
  ]) {
    assert.ok(APP_JS.includes(phrase), `shipped app bundle is missing: ${phrase}`);
  }
  assert.ok(!APP_JS.includes("Set up with Face ID"));
  assert.ok(!APP_JS.includes("Works on every device you own"));
});

test("the shipped owner app uses two meaning-search counts without the old progress percentage", () => {
  assert.ok(APP_JS.includes("Meaning search covers "));
  assert.ok(APP_JS.includes(" chunks; keyword search covers all"));
  assert.ok(APP_JS.includes("Meaning search is still counting chunks; keyword search covers all"));
  assert.equal(APP_JS.includes("percent_visible"), false);
});

test("the shell is never cached, so an upgrade actually reaches the client", async () => {
  // Caught in a real browser: without this the shell cached heuristically and
  // kept serving a previous build's owner name and bundle id.
  const response = await worker.fetch(new Request(`${ORIGIN}/app`), env);
  assert.match(response.headers.get("Cache-Control") || "", /no-store/);
  const html = await response.text();
  assert.match(html, /data-owner="Dana Okonkwo"/);
});

test("nothing is inline any more, so the policy forbids inline", async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/app`), env);
  const csp = response.headers.get("Content-Security-Policy") || "";
  assert.match(csp, /script-src 'self'/);
  assert.ok(!csp.includes("unsafe-inline"), "the bundle removed the need for unsafe-inline");
  assert.match(csp, /frame-ancestors 'none'/);
});

test("fetching the page never consumes an enrollment code", async () => {
  // Link scanners auto-fetch. If GET burned the code, the preview generated by
  // the client's own messaging app would destroy the invite before they tapped.
  let wrote = false;
  const dbEnv = {
    ...env,
    STORAGE: "d1",
    DB: { prepare: () => ({ bind: () => ({ first: async () => { wrote = true; return null; }, all: async () => ({ results: [] }), run: async () => { wrote = true; return {}; } }) }) },
  };
  const response = await worker.fetch(new Request(`${ORIGIN}/app#enroll=whatever`), dbEnv);
  assert.equal(response.status, 200);
  assert.equal(wrote, false, "GET /app must not touch enrollment state");
});

test("owner shell advertises only the setup routes enabled on this install", () => {
  for (const google of ["0", "1"]) for (const microsoft of ["0", "1"]) {
    const html = appPageHtml({ CLOUD_GOOGLE_ENABLED: google, CLOUD_MICROSOFT_ENABLED: microsoft }, ORIGIN);
    const root = html.match(/<div id="root"[^>]+>/)?.[0];
    assert.ok(root);
    assert.ok(root.includes(`data-google-cloud="${google}"`));
    assert.ok(root.includes(`data-microsoft-cloud="${microsoft}"`));
  }
});

const settingsPath = "/api/app/brain-settings";
const settingsNow = Date.parse("2026-12-14T12:00:00Z");
async function settingsFixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: settingsNow });
  t.mock.method(globalThis, "fetch", () => assert.fail("external request"));
  const f = await createProductFixture();
  t.after(() => f.close());
  const owner = await f.ownerHeaders();
  const read = async () => {
    const reply = await f.post(settingsPath, {}, owner);
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get("cache-control"), /no-store/);
    return reply.json();
  };
  return { ...f, owner, read };
}

test("Brain settings requires a live full owner and refuses setting writes", async t => {
  const f = await settingsFixture(t);
  f.raw(`INSERT INTO grants (grant_id,display_name,capabilities,created_at,created_by,scope_include,scope_exclude)
    VALUES ('g_settings','Reviewer','["administer"]',?,'owner','{"all":true}','[]')`, settingsNow);
  const guest = await f.ownerHeaders({ grantId: "g_settings" });
  assert.equal((await (await f.post("/api/app/me", {}, guest)).json()).principal.kind, "grant");
  f.env.OCR_ENABLED = "0";
  assert.equal((await f.read()).ocr_enabled, false);
  const start = f.seen.sql.length;
  for (const [headers, status] of [[{}, 401], [{ Cookie: f.owner.Cookie }, 401],
    [{ "X-Admin-Key": f.env.ADMIN_KEY }, 401], [guest, 403], [{ ...f.owner, Origin: "https://other.invalid" }, 403]]) {
    assert.equal((await f.post(settingsPath, {}, headers)).status, status);
  }
  assert.equal((await f.post(settingsPath, { ocr_enabled: true }, f.owner)).status, 400);
  assert.equal(f.seen.sql.slice(start).some(sql => /FROM sources\b|FROM source_events/.test(sql)), false);
  assert.equal((await f.read()).ocr_enabled, false);
});

test("Brain settings uses the OCR gate, last daily receipt and only Drive selections", async t => {
  const f = await settingsFixture(t);
  f.env.OCR_ENABLED = "1";
  const loaded = "2026-12-12T08:20:00.000Z";
  f.raw(`INSERT INTO sources(name, kind, status, created_at, last_ingest_at, scope)
    VALUES ('private-drive','drive','ready',?1,?1,?2),('other','upload','ready',?1,?3,NULL)`,
    loaded, JSON.stringify({ root_folder_ids: ["private-a","private-b"], exclude_file_ids: ["skip"] }), new Date(settingsNow).toISOString());
  f.raw(`INSERT INTO source_events(source_name,event,at,detail) VALUES ('health:daily:v1','health_daily_v1',?,?)`,
    "2026-12-14T09:15:00.000Z", JSON.stringify({ result: "partial", local_version: "0.4.52" }));
  assert.deepEqual(await f.read(), {
    ocr_enabled: true, daily: { age_hours: 2, result: "partial" },
    drive: { folder_selections: 2, last_ingest_at: loaded },
  });
  f.env.OCR_ENABLED = "0";
  f.env.HEALTH_CAUSES_ENABLED = "0";
  f.raw("INSERT INTO sources(name,kind,created_at,scope) VALUES ('incomplete','drive',?,NULL)", loaded);
  assert.deepEqual(await f.read(), {
    ocr_enabled: false, daily: null, drive: { folder_selections: null, last_ingest_at: loaded, multiple_sources: true },
  });
});

test("Brain settings never fabricates Drive or schedule data from missing, malformed or failed reads", async t => {
  const f = await settingsFixture(t);
  assert.deepEqual(await f.read(), { ocr_enabled: false, daily: null, drive: null });
  f.raw("INSERT INTO sources(name,kind,created_at,scope,last_ingest_at) VALUES ('drive','drive',?,?,?)",
    "2026-12-01T00:00:00.000Z", '{"root_folder_ids":["dup","dup"]}', "2027-01-01T00:00:00.000Z");
  assert.deepEqual((await f.read()).drive, { folder_selections: null, last_ingest_at: null });
  f.control.failOn = /FROM sources\b|FROM source_events/;
  const start = f.seen.sql.length;
  assert.deepEqual(await f.read(), { ocr_enabled: false, daily: null, drive: null });
  assert.equal(f.seen.sql.slice(start).filter(sql => f.control.failOn.test(sql)).length, 2);
});

test("Drive reports saved selections per source, independent of daily receipt availability", async t => {
  const f = await settingsFixture(t);
  const latest = "2026-12-14T10:00:00.000Z";
  for (const [name, stamp] of [["first", latest], ["second", "2026-12-13T10:00:00.000Z"]]) {
    f.raw("INSERT INTO sources(name,kind,created_at,scope,last_ingest_at) VALUES (?,'drive',?,?,?)",
      name, stamp, JSON.stringify({ root_folder_ids: ["shared"] }), stamp);
  }
  f.control.failOn = /FROM source_events/;
  const start = f.seen.sql.length;
  const status = await f.read();
  assert.ok(f.seen.sql.slice(start).some(sql => f.control.failOn.test(sql)));
  assert.deepEqual(status.drive, { folder_selections: 2, multiple_sources: true, last_ingest_at: latest });
  assert.equal(status.daily, null);
  f.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  assert.deepEqual(await f.read(), { ocr_enabled: false, daily: null, drive: null });
});
