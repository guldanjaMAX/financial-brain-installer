import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, generateKeyPairSync, sign, verify, randomUUID } from "node:crypto";
import { createOwnerMailOutbox } from "../src/lib/owner-mail-outbox.js";
import { ledgerCashPosition } from "../src/lib/fin-d1.js";
import { TEST_COMMANDS, POST_LAUNCHER_TEST_COMMANDS, parseTestCommand } from "../../scripts/run-test-chain.mjs";
import { RECOVERY_DURABLE_TABLES, V048_RECOVERY_DURABLE_TABLES, recoveryExportTables,
  recoveryBoundarySeedResetSql } from "../../operations/cloudflare-recovery-adapter.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const NOW = Date.parse("2026-11-29T12:00:00Z");
const OWNER = "1".repeat(64), BRAIN = "2".repeat(64);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const canonical = (value) => value && typeof value === "object"
  ? Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`
  : JSON.stringify(value);
const unsigned = ({ signature, ...body }) => body;
const SCRATCH = process.env.TEST_TMPDIR || tmpdir();
const schemaFile = join(SCRATCH, `owner-mail-schema-${randomUUID()}.sqlite`);
let schemaReady = false;
after(() => { if (schemaReady) rmSync(schemaFile); });
let originalFetch, networkCalls;
beforeEach(() => {
  originalFetch = globalThis.fetch; networkCalls = 0;
  globalThis.fetch = async () => { networkCalls++; throw new Error("offline test forbids network"); };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  assert.equal(networkCalls, 0, "no network path was entered");
});

// Real SQL and transactions, with faults at the persistence boundary. The
// adapter does not interpret product SQL or pretend that a failed batch wrote.
function database(raw, counters) {
  return {
    prepare(sql) {
      const shape = (args = []) => ({
        sql, args,
        bind: (...values) => shape(values),
        first: async () => { counters.sql++; return raw.prepare(sql).get(...args) ?? null; },
        all: async () => { counters.sql++; return { results: raw.prepare(sql).all(...args) }; },
        run: async () => {
          counters.sql++;
          const row = raw.prepare(sql).run(...args);
          return { meta: { changes: Number(row.changes) } };
        },
      });
      return shape();
    },
    async batch(statements) {
      counters.batch++;
      raw.exec("BEGIN IMMEDIATE");
      try {
        const results = [];
        for (let index = 0; index < statements.length; index++) {
          if (counters.failAt === index) {
            counters.faults++;
            throw new Error("fixture persistence unavailable");
          }
          counters.sql++;
          const { sql, args } = statements[index];
          const result = raw.prepare(sql).run(...args);
          results.push({ meta: { changes: Number(result.changes) } });
        }
        raw.exec("COMMIT");
        return results;
      } catch (error) { raw.exec("ROLLBACK"); throw error; }
    },
  };
}

function fixture(t) {
  if (!schemaReady) {
    const schema = new DatabaseSync(schemaFile);
    schema.exec("PRAGMA foreign_keys = ON");
    const migrations = join(ROOT, "migrations/d1");
    const files = readdirSync(migrations).filter((n) => n.endsWith(".sql")).sort();
    for (const name of files) schema.exec(readFileSync(join(migrations, name), "utf8"));
    schema.close(); schemaReady = true;
    console.log(`Actual migrations applied to pristine schema: ${files.length}`);
  }
  // Fresh closed-file copies preserve real constraints while avoiding hundreds
  // of repeated schema builds on the shared host. No fixture data is reused.
  const scratch = mkdtempSync(join(SCRATCH, "mail-"));
  const file = join(scratch, "synthetic.sqlite");
  copyFileSync(schemaFile, file);
  let raw = new DatabaseSync(file);
  raw.exec("PRAGMA foreign_keys = ON");
  const keys = generateKeyPairSync("ed25519");
  let now = NOW, sequence = 0;
  const counters = { sql: 0, batch: 0, checkpoints: 0, proofs: 0, faults: 0, sends: 0, failAt: -1, decisions: {} };
  const config = () => ({
    DB: database(raw, counters), ownerHash: OWNER, brainHash: BRAIN, clock: () => now,
    observeDecision(name) { counters.decisions[name] = (counters.decisions[name] ?? 0) + 1; },
    async verifyCheckpoint(checkpoint) {
      counters.checkpoints++;
      return verify(null, Buffer.from(canonical(unsigned(checkpoint))), keys.publicKey,
        Buffer.from(checkpoint.signature, "base64url"));
    },
    async verifyAddressProof({ intent, proof }) {
      counters.proofs++;
      const valid = typeof proof === "string" && verify(null, Buffer.from(canonical(intent)),
        keys.publicKey, Buffer.from(proof, "base64url"));
      return { verified: valid, userVerified: valid, fullOwner: valid, mailboxVerified: valid };
    },
  });
  let service = createOwnerMailOutbox(config());
  const event = (type = "login", outcome = "success", extras = {}) => ({
    id: randomUUID(), sequence: ++sequence, type, outcome, time: now - 1000,
    assistant: "remote_assistant", profile: "librarian", capabilities: ["corpus:read", "money:read"], client_hash: "3".repeat(64),
    tools: ["ask", "search"], boundary_hash: "4".repeat(64), expires_at: now + 600_000,
    intent_hash: null, ...extras,
  });
  function receipt(events = [event()], kind = "security", period = null) {
    const payload = { kind, period, events };
    const body = {
      version: 1, owner_hash: OWNER, brain_hash: BRAIN,
      sequence: Math.max(0, ...events.map((e) => e.sequence)), chain_hash: "5".repeat(64),
      receipt_hash: hash(canonical(payload)), issued_at: now, key_id: "6".repeat(64),
    };
    return { ...payload, checkpoint: { ...body,
      signature: sign(null, Buffer.from(canonical(body)), keys.privateKey).toString("base64url") } };
  }
  async function address(newAddress = "owner@old.invalid", overrides = {}) {
    const current = raw.prepare("SELECT * FROM owner_mail_addresses WHERE owner_hash = ? AND brain_hash = ?")
      .get(OWNER, BRAIN);
    const intent = {
      version: 1, owner_hash: OWNER, brain_hash: BRAIN,
      old_address: current?.address ?? null, new_address: newAddress,
      address_version: Number(current?.version ?? 0), nonce: randomUUID(), event_id: randomUUID(),
      issued_at: now, expires_at: now + 60_000, ...overrides,
    };
    const proof = sign(null, Buffer.from(canonical(intent)), keys.privateKey).toString("base64url");
    const mail = receipt([event(current ? "address_changed" : "address_verified", "success", {
      id: intent.event_id, intent_hash: hash(canonical(intent)),
    })]);
    return { intent, proof, receipt: mail };
  }
  async function seed() {
    assert.equal((await service.changeAddress(await address())).changed, true);
    const calls = [];
    await service.drain({ send: async (message) => { calls.push(message); return { status: "delivered" }; } });
    assert.equal(calls.length, 1, "verified-address green control reaches the adapter");
  }
  t.after(() => { raw.close(); rmSync(scratch, { recursive: true, force: true }); });
  return {
    counters, event, receipt, address, seed,
    get raw() { return raw; }, get service() { return service; },
    makeService(overrides) { return createOwnerMailOutbox({ ...config(), ...overrides }); },
    advance(ms) { now += ms; },
    recreate() { service = createOwnerMailOutbox(config()); },
    restart() { raw.close(); raw = new DatabaseSync(file); raw.exec("PRAGMA foreign_keys = ON"); this.recreate(); },
    async send(result = { status: "delivered" }) {
      const messages = [];
      const stats = await service.drain({ send: async (message) => {
        counters.sends++; messages.push(message);
        if (result instanceof Error) throw result;
        return result;
      } });
      return { messages, stats };
    },
  };
}

test("migrated SQL retains each login outcome and sensitive action once", async (t) => {
  const f = fixture(t); await f.seed();
  const types = ["login", "consent", "grant", "renewal", "replay", "disconnect", "recovery", "limit", "sensitive_change"];
  for (const type of types) {
    for (const outcome of ["success", "failure", "cancelled", "unknown"]) {
      const input = f.receipt([f.event(type, outcome)]);
      const a = await f.service.enqueue(input), b = await f.service.enqueue(input);
      assert.equal(a.id, b.id);
    }
  }
  const sent = await f.send();
  assert.equal(sent.messages.length, 36);
  assert.equal(new Set(sent.messages.map((m) => m.idempotencyKey)).size, 36);
  assert.equal((await f.send()).messages.length, 0);
  assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM owner_mail_events").get().n, 37);
});

test("failure, restart and due-time retry preserve the receipt and app status", async (t) => {
  const f = fixture(t); await f.seed();
  await f.service.enqueue(f.receipt());
  const failed = await f.send(new Error(["fixture", "private detail"].join(":")));
  assert.equal(failed.messages.length, 1);
  let status = await f.service.status();
  assert.equal(status.retrying, 1); assert.equal(status.problem, "transport_unknown");
  assert.match(status.message, /delayed/i);
  f.restart();
  assert.equal((await f.send()).messages.length, 0, "backoff is durable across restart");
  f.advance(60_000);
  const success = await f.send();
  assert.equal(success.messages.length, 1);
  assert.equal(success.messages[0].idempotencyKey, failed.messages[0].idempotencyKey);
  status = await f.service.status(); assert.equal(status.retrying, 0); assert.equal(status.delivered, 2);
});

test("throttle and mailbox rejection remain visible and retry successfully", async (t) => {
  const f = fixture(t); await f.seed();
  for (const failure of ["throttled", "rejected", "unknown"]) {
    await f.service.enqueue(f.receipt());
    const result = await f.send({ status: failure, retryAfterMs: 120_000 });
    assert.equal(result.messages.length, 1);
    assert.equal((await f.service.status()).problem, failure);
    f.advance(120_000);
    assert.equal((await f.send()).messages.length, 1);
  }
});

test("provider acceptance never claims confirmed delivery", async (t) => {
  const f = fixture(t); await f.seed(); await f.service.enqueue(f.receipt());
  assert.equal((await f.send({ status: "accepted" })).messages.length, 1);
  const status = await f.service.status();
  assert.equal(status.accepted, 1); assert.equal(status.delivered, 1);
  assert.match(status.message, /not confirmed/i);
});

test("two independent drainers claim one send and keep one logical receipt", async (t) => {
  const f = fixture(t); await f.seed(); await f.service.enqueue(f.receipt());
  let release, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const a = f.service.drain({ send: async () => { calls++; entered(); await blocked; return { status: "delivered" }; } });
  await started; f.recreate();
  assert.equal((await f.send()).messages.length, 0);
  release(); await a;
  assert.equal(calls, 1); assert.equal((await f.service.status()).delivered, 2);
});

test("lost acknowledgement retries the same identity after the durable lease expires", async (t) => {
  const f = fixture(t); await f.seed(); await f.service.enqueue(f.receipt());
  const seen = [];
  let fault = true;
  f.raw.exec(`CREATE TRIGGER fail_mail_ack BEFORE UPDATE ON owner_mail_outbox
    WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'fixture ack fault'); END;`);
  await assert.rejects(f.service.drain({ send: async (m) => {
    seen.push(m.idempotencyKey); assert.equal(fault, true); return { status: "delivered" };
  } }), /persistence/);
  assert.equal(seen.length, 1); assert.equal((await f.service.status()).sending, 1);
  f.raw.exec("DROP TRIGGER fail_mail_ack"); fault = false; f.restart(); f.advance(60_000);
  const recovered = await f.send();
  assert.equal(recovered.messages.length, 1); assert.equal(recovered.messages[0].idempotencyKey, seen[0]);
});

test("expired drainer cannot overwrite the result from a newer lease", async (t) => {
  const f = fixture(t); await f.seed(); await f.service.enqueue(f.receipt());
  let release, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const old = f.service.drain({ send: async () => { entered(); await blocked; return { status: "rejected" }; } });
  await started; f.advance(60_000); f.recreate();
  assert.equal((await f.send()).messages.length, 1);
  release(); await old;
  const status = await f.service.status(); assert.equal(status.retrying, 0); assert.equal(status.delivered, 2);
});

test("address mutation, proof consumption and old/new outboxes commit atomically", async (t) => {
  const f = fixture(t); await f.seed();
  const input = await f.address("owner@new.invalid");
  f.counters.failAt = 3;
  await assert.rejects(f.service.changeAddress(input), /persistence/);
  assert.equal(f.counters.faults, 1); assert.equal(f.counters.proofs, 2);
  assert.equal(f.raw.prepare("SELECT address FROM owner_mail_addresses").get().address, "owner@old.invalid");
  assert.equal((await f.send()).messages.length, 0);
  f.counters.failAt = -1;
  assert.equal((await f.service.changeAddress(input)).changed, true);
  const sent = await f.send();
  assert.deepEqual(sent.messages.map((m) => m.to).sort(), ["owner@new.invalid", "owner@old.invalid"]);
  assert.equal(sent.messages[0].text, sent.messages[1].text, "address values stay in the envelope only");
  await assert.rejects(f.service.changeAddress(input), /stale|replay/);
  assert.equal((await f.send()).messages.length, 0);
});

test("warm session, swapped address, expired proof and restricted passkey cannot change address", async (t) => {
  const f = fixture(t); await f.seed();
  let input = await f.address("owner@new.invalid");
  const before = f.counters.proofs;
  await assert.rejects(f.service.changeAddress({ ...input, proof: "warm-session" }), /proof/);
  assert.equal(f.counters.proofs, before + 1);
  input.intent.new_address = "owner@other.invalid";
  input.receipt = f.receipt([f.event("address_changed", "success", {
    id: input.intent.event_id, intent_hash: hash(canonical(input.intent)),
  })]);
  await assert.rejects(f.service.changeAddress(input), /proof/);
  assert.equal(f.counters.proofs, before + 2);
  input = await f.address("owner@new.invalid", { issued_at: NOW - 600_000, expires_at: NOW - 1 });
  const freshness = f.counters.decisions.address_freshness;
  await assert.rejects(f.service.changeAddress(input), /fresh/);
  assert.equal(f.counters.decisions.address_freshness, freshness + 1);
  const config = {
    DB: database(f.raw, f.counters), ownerHash: OWNER, brainHash: BRAIN, clock: () => NOW,
    verifyCheckpoint: async () => true,
    verifyAddressProof: async () => { f.counters.proofs++; return {
      verified: true, userVerified: true, fullOwner: false, mailboxVerified: true,
    }; },
  };
  await assert.rejects(createOwnerMailOutbox(config).changeAddress(await f.address("owner@new.invalid")), /proof/);
  assert.equal(f.counters.proofs, before + 3);
  assert.equal(f.raw.prepare("SELECT address FROM owner_mail_addresses").get().address, "owner@old.invalid");
  assert.equal((await f.send()).messages.length, 0);
  assert.equal((await f.service.changeAddress(await f.address("owner@new.invalid"))).changed, true);
  assert.equal((await f.send()).messages.length, 2);
});

test("racing address changes cannot split the address from its notices", async (t) => {
  const f = fixture(t); await f.seed();
  const a = await f.address("owner@one.invalid"), b = await f.address("owner@two.invalid");
  const results = await Promise.allSettled([f.service.changeAddress(a), f.service.changeAddress(b)]);
  assert.equal(results.filter((r) => r.status === "fulfilled" && r.value.changed).length, 1);
  assert.match(results.find((r) => r.status === "rejected").reason.message, /stale/,
    "the losing request reaches the SQL compare-and-set rather than a fixture lock error");
  assert.equal(f.raw.prepare("SELECT version FROM owner_mail_addresses").get().version, 2);
  assert.equal((await f.send()).messages.length, 2);
  assert.equal(f.counters.proofs, 3);
});

test("address notifications keep original recipients through later changes and restart", async (t) => {
  const f = fixture(t); await f.seed();
  const ordinary = f.receipt(); await f.service.enqueue(ordinary);
  await f.service.changeAddress(await f.address("owner@new.invalid"));
  await f.service.enqueue(ordinary); f.restart();
  const sent = await f.send();
  assert.equal(sent.messages.length, 3);
  const original = sent.messages.find((m) => m.text.includes(ordinary.events[0].id));
  assert.equal(original.to, "owner@old.invalid");
});

test("grouped failed attempts retain every event and a single logical notice", async (t) => {
  const f = fixture(t); await f.seed();
  const events = Array.from({ length: 8 }, () => f.event("login", "failure"));
  const input = f.receipt(events, "failed_attempts");
  await f.service.enqueue(input); await f.service.enqueue(input);
  const sent = await f.send(); assert.equal(sent.messages.length, 1);
  for (const e of events) assert.ok(sent.messages[0].text.includes(e.id));
  assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM owner_mail_events").get().n, 9);
  await assert.rejects(f.service.enqueue(f.receipt([f.event("grant")], "failed_attempts")), /group/);
  assert.equal((await f.send()).messages.length, 0);
});

test("closed daily summaries cover ordinary reads without mailing evidence", async (t) => {
  const f = fixture(t); await f.seed();
  const start = Date.parse("2026-11-28T00:00:00Z"), end = start + 86_400_000;
  const reads = Array.from({ length: 3 }, (_, i) => f.event("ordinary_read", "success", { time: start + i * 1000 }));
  const input = f.receipt(reads, "daily", { start, end });
  await f.service.enqueue(input); await f.service.enqueue(input);
  const sent = await f.send(); assert.equal(sent.messages.length, 1);
  assert.match(sent.messages[0].text, /Ordinary reads: 3/);
  assert.match(sent.messages[0].text, /2026-11-28/);
  const open = f.receipt([f.event("ordinary_read")], "daily", { start: end, end: end + 86_400_000 });
  await assert.rejects(f.service.enqueue(open), /closed/);
  assert.equal((await f.send()).messages.length, 0);
});

test("signed checkpoint, exact payload digest and owner binding are all required", async (t) => {
  const f = fixture(t); await f.seed(); const before = f.counters.checkpoints;
  const forged = f.receipt(); forged.checkpoint.signature = "A".repeat(86);
  await assert.rejects(f.service.enqueue(forged), /checkpoint/);
  assert.equal(f.counters.checkpoints, before + 1);
  const swapped = f.receipt(); swapped.events[0].outcome = "failure";
  const digestDecisions = f.counters.decisions.checkpoint_digest;
  await assert.rejects(f.service.enqueue(swapped), /digest/);
  assert.equal(f.counters.decisions.checkpoint_digest, digestDecisions + 1);
  const other = f.receipt(); other.checkpoint.owner_hash = "9".repeat(64);
  const bindingDecisions = f.counters.decisions.checkpoint_binding;
  await assert.rejects(f.service.enqueue(other), /binding/);
  assert.equal(f.counters.decisions.checkpoint_binding, bindingDecisions + 1);
  assert.equal((await f.send()).messages.length, 0);
  await f.service.enqueue(f.receipt()); assert.equal((await f.send()).messages.length, 1);
});

test("a conflicting event or daily seal cannot silently replace a retained receipt", async (t) => {
  const f = fixture(t); await f.seed();
  const input = f.receipt(); await f.service.enqueue(input);
  const changed = structuredClone(input.events); changed[0].outcome = "failure";
  await assert.rejects(f.service.enqueue(f.receipt(changed)), /conflict|persistence/);
  assert.equal((await f.send()).messages.length, 1);
  const period = { start: NOW - 129_600_000, end: NOW - 43_200_000 };
  const first = f.event("ordinary_read", "success", { time: period.start + 1 });
  await f.service.enqueue(f.receipt([first], "daily", period));
  await assert.rejects(f.service.enqueue(f.receipt([first,
    f.event("ordinary_read", "success", { time: period.start + 2 })], "daily", period)), /conflict|persistence/);
  assert.equal((await f.send()).messages.length, 1);
});

test("template allowlist excludes raw content, identifiers, links and provider errors", async (t) => {
  const f = fixture(t); await f.seed();
  const secret = ["fixture-user", "fixture-value"].join(":");
  const e = f.event(); e.subject = secret;
  await assert.rejects(f.service.enqueue(f.receipt([e])), /fields/);
  const extra = f.receipt(); extra.checkpoint.link = ["https://", secret, "@example.invalid"].join("");
  await assert.rejects(f.service.enqueue(extra), /fields/);
  const badIdentity = f.event(); badIdentity.assistant = secret;
  await assert.rejects(f.service.enqueue(f.receipt([badIdentity])), /event/);
  await f.service.enqueue(f.receipt());
  const sent = await f.send({ status: "delivered", private_detail: secret });
  assert.equal(sent.messages.length, 1);
  const message = sent.messages[0];
  assert.ok(message.text.includes("Signed checkpoint:"));
  assert.ok(message.text.includes("Expires:")); assert.ok(message.text.includes("ask, search"));
  assert.ok(message.text.includes("Assistant: remote_assistant"));
  assert.ok(!JSON.stringify(message).includes(secret));
  assert.ok(!/https?:\/\//.test(message.text));
  assert.ok(message.html.includes("<pre>"));
});

test("delivery failure preserves the real ledger reader and every financial row", async (t) => {
  const f = fixture(t); await f.seed();
  const recorded = "2026-11-29T12:00:00Z";
  f.raw.prepare(`INSERT INTO fin_entities (tenant_id, entity_slug, legal_name, kind,
    provenance, basis_state, recorded_at) VALUES ('primary', 'owner', 'Owner', 'household',
    'owner_stated', 'confirmed', ?)`).run(recorded);
  f.raw.prepare(`INSERT INTO fin_accounts (tenant_id, account_slug, entity_slug, label,
    account_kind, balance_role, provenance, basis_state, recorded_at)
    VALUES ('primary', 'checking', 'owner', 'Checking', 'checking', 'asset', 'owner_stated', 'confirmed', ?)`).run(recorded);
  f.raw.prepare(`INSERT INTO fin_balance_snapshots (tenant_id, account_slug, as_of_date,
    current_minor, provenance, basis_state, recorded_at)
    VALUES ('primary', 'checking', '2026-11-29', 12500, 'owner_stated', 'confirmed', ?)`).run(recorded);
  const env = { DB: database(f.raw, f.counters) };
  const read = () => ledgerCashPosition(env, { asOf: "2026-11-29" });
  const supported = await read(); assert.equal(supported.total_minor, 12500);
  const tables = f.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fin_%' ORDER BY name").all();
  const snapshot = () => canonical(tables.map(({ name }) => [name, f.raw.prepare(`SELECT * FROM ${name}`).all()]));
  const financialRows = snapshot();
  await f.service.enqueue(f.receipt());
  assert.equal((await f.send(new Error("fixture outage"))).messages.length, 1);
  assert.deepEqual(await read(), supported);
  assert.equal(snapshot(), financialRows);
  assert.equal((await f.service.status()).retrying, 1);
  f.advance(60_000); assert.equal((await f.send()).messages.length, 1);
  assert.deepEqual(await read(), supported); assert.equal(snapshot(), financialRows);
});

test("proof that expires inside its verifier cannot commit an address change", async (t) => {
  const f = fixture(t); await f.seed(); const input = await f.address("owner@new.invalid");
  let entered = 0;
  const delayed = f.makeService({ verifyAddressProof: async () => {
    entered++; f.advance(120_000);
    return { verified: true, userVerified: true, fullOwner: true, mailboxVerified: true };
  } });
  await assert.rejects(delayed.changeAddress(input), /fresh/);
  assert.equal(entered, 1);
  assert.equal(f.raw.prepare("SELECT address FROM owner_mail_addresses").get().address, "owner@old.invalid");
  assert.equal((await f.send()).messages.length, 0);
  assert.equal((await f.service.changeAddress(await f.address("owner@new.invalid"))).changed, true);
  assert.equal((await f.send()).messages.length, 2);
});

test("a closed quiet day still produces one durable zero-read summary", async (t) => {
  const f = fixture(t); await f.seed();
  const start = Date.parse("2026-11-28T00:00:00Z"), end = start + 86_400_000;
  const input = f.receipt([], "daily", { start, end });
  await f.service.enqueue(input); await f.service.enqueue(input);
  const sent = await f.send(); assert.equal(sent.messages.length, 1);
  assert.match(sent.messages[0].text, /Ordinary reads: 0/);
  assert.equal((await f.send()).messages.length, 0);
});

test("tampered retained content cannot escape through the email renderer", async (t) => {
  const f = fixture(t); await f.seed(); const input = f.receipt();
  const { id } = await f.service.enqueue(input);
  const original = f.raw.prepare("SELECT payload_json FROM owner_mail_receipts WHERE receipt_id = ?").get(id).payload_json;
  const changed = JSON.parse(original); changed.events[0].assistant = "private fixture content";
  f.raw.prepare("UPDATE owner_mail_receipts SET payload_json = ? WHERE receipt_id = ?").run(JSON.stringify(changed), id);
  const before = f.counters.decisions.payload_validation;
  assert.equal((await f.send()).messages.length, 0);
  assert.equal(f.counters.decisions.payload_validation, before + 1);
  assert.equal((await f.service.status()).problem, "receipt_invalid");
  f.raw.prepare("UPDATE owner_mail_receipts SET payload_json = ? WHERE receipt_id = ?").run(original, id);
  f.advance(60_000);
  assert.equal((await f.send()).messages.length, 1);
});

test("digest-shaped fields require exact strings before authentication", async (t) => {
  const f = fixture(t); await f.seed();
  const e = f.event(); e.client_hash = [e.client_hash];
  const before = f.counters.decisions.payload_validation;
  await assert.rejects(f.service.enqueue(f.receipt([e])), /event/);
  assert.equal(f.counters.decisions.payload_validation, before + 1);
  assert.equal((await f.send()).messages.length, 0);
  await f.service.enqueue(f.receipt()); assert.equal((await f.send()).messages.length, 1);
});

test("the new suite joins the explicit graph and the two shipped files join the package allowlist", () => {
  const suite = "worker/test/owner-mail-outbox.test.mjs";
  const scheduled = (commands) => commands.filter((command) => parseTestCommand(command).args?.includes(suite));
  assert.equal(scheduled(TEST_COMMANDS).length, 1);
  assert.equal(scheduled(POST_LAUNCHER_TEST_COMMANDS).length, 1);
  const privacy = readFileSync(join(ROOT, "test/package-privacy.test.mjs"), "utf8");
  for (const file of ["migrations/d1/0082_owner_mail_outbox.sql", "worker/src/lib/owner-mail-outbox.js"]) {
    assert.ok(privacy.includes(JSON.stringify(file)));
  }
});

test("schema 82 inventories mail state but never exports live mailbox authority or recipient snapshots", () => {
  const files = readdirSync(join(ROOT, "migrations/d1")).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort();
  assert.equal(files.length, 106);
  assert.equal(files[81], "0082_owner_mail_outbox.sql");
  assert.equal(files[82], "0083_connector_limits.sql");
  assert.equal(files[83], "0084_passkey_recovery.sql");
  assert.equal(files[84], "0085_refresh_runner.sql");
  assert.deepEqual(files.slice(86), [
    "0087_fin_transactions_posted_on_index.sql",
    "0088_owner_reports.sql",
    "0089_plaid_transfer_evidence.sql",
    "0090_monthly_report_packs.sql",
    "0091_source_progress.sql",
    "0092_provider_signin.sql",
    "0093_bank_balance_checks.sql",
    "0094_drive_account_identity.sql",
    "0095_answer_selfcheck_newest.sql",
    "0096_connector_save_consent.sql",
    "0097_answer_selfcheck_citation_index.sql",
    "0098_plaid_refresh_owner.sql",
    "0099_microsoft_cloud.sql",
    "0100_cloud_sync_status.sql",
    "0101_history_load.sql",
    "0102_conversation_summaries.sql",
    "0103_conversation_summaries_on_request.sql",
    "0104_owner_saved_images.sql",
    "0105_feed_replaces_import.sql",
    "0106_folder_photo_originals.sql",
  ]);
  const mailTables = ["owner_mail_addresses", "owner_mail_address_changes", "owner_mail_receipts",
    "owner_mail_events", "owner_mail_outbox"];
  const current = recoveryExportTables([{ version: 82 }]);
  assert.ok(current.includes("documents"), "actual nonempty export decision reached");
  assert.ok(current.includes("security_audit_events"), "audit history remains recoverable");
  assert.equal(recoveryBoundarySeedResetSql([{ version: 82 }]), recoveryBoundarySeedResetSql([{ version: 81 }]));
  for (const table of mailTables) {
    assert.ok(RECOVERY_DURABLE_TABLES.includes(table), `schema inventory: ${table}`);
    assert.ok(!current.includes(table), `live mail state excluded: ${table}`);
    assert.ok(!recoveryExportTables([{ version: 81 }]).includes(table));
    assert.ok(!V048_RECOVERY_DURABLE_TABLES.includes(table));
  }
});

test("local maintenance receipt discloses the existing full capability profile", async (t) => {
  const f = fixture(t); await f.seed();
  const e = f.event("sensitive_change", "success", { assistant: "local_maintenance", profile: "owner-assistant",
    capabilities: ["corpus:read", "curated:write", "diagnostics:read", "money:read"] });
  await f.service.enqueue(f.receipt([e]));
  const sent = await f.send(); assert.equal(sent.messages.length, 1);
  assert.match(sent.messages[0].text, /Profile: owner-assistant/);
  assert.match(sent.messages[0].text, /curated:write/);
  assert.match(sent.messages[0].text, /diagnostics:read/);
});

test("mail uses the signed capability snapshot rather than a later profile definition", async (t) => {
  const f = fixture(t); await f.seed();
  const e = f.event("grant", "success", { capabilities: ["corpus:read"] });
  await f.service.enqueue(f.receipt([e]));
  const sent = await f.send(); assert.equal(sent.messages.length, 1);
  assert.match(sent.messages[0].text, /permitted capabilities: corpus:read\n/);
  assert.doesNotMatch(sent.messages[0].text, /money:read/);
});
