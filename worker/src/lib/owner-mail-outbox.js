/**
 * Durable, inert mail projection for authenticated security events.
 *
 * No router, timer, provider, credential lookup or answer engine is attached.
 * The caller supplies JOB 07's authenticated checkpoint/complete daily seal,
 * a fresh full-owner + mailbox proof verifier and a bounded mail adapter.
 * D1 batch transactions bind address changes to both notices. A leased drain
 * runs independently of answers. Delivery is at least once after ambiguous
 * transport/ack failure; stable adapter idempotency keys identify retries.
 */

import { AGENT_PROFILES } from "./agent-authority.js";

const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const TOOLS = new Set(["ask", "search", "fetch", "brain_money_overview", "brain_money_guide", "brain_money_query"]);
const CAPABILITIES = new Set(["corpus:read", "curated:write", "diagnostics:read", "money:read", "corpus:delete:preview"]);
const TYPES = new Set(["login", "consent", "grant", "renewal", "replay", "disconnect", "recovery", "limit",
  "sensitive_change", "address_changed", "address_verified", "ordinary_read"]);
const OUTCOMES = new Set(["success", "failure", "cancelled", "unknown"]);
const ASSISTANTS = new Set(["owner", "remote_assistant", "local_maintenance", "unknown"]);
const EVENT_KEYS = ["id", "sequence", "type", "outcome", "time", "assistant", "profile", "capabilities", "client_hash", "tools",
  "boundary_hash", "expires_at", "intent_hash"];
const CHECKPOINT_KEYS = ["version", "owner_hash", "brain_hash", "sequence", "chain_hash", "receipt_hash",
  "issued_at", "key_id", "signature"];
const INTENT_KEYS = ["version", "owner_hash", "brain_hash", "old_address", "new_address", "address_version",
  "nonce", "event_id", "issued_at", "expires_at"];
const LEASE_MS = 30_000;
const FRESH_MS = 5 * 60_000;

function problem(code) {
  // Never interpolate provider errors, proof material or untrusted input.
  return new Error(`owner_mail_${code}`);
}

function fields(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every((k) => Object.hasOwn(value, k))) {
    throw problem("fields_invalid");
  }
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const integer = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 8_640_000_000_000_000;
const email = (value) => typeof value === "string" && value.length <= 254 &&
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,63}$/.test(value) &&
  !value.includes("..") && !value.split("@")[0].startsWith(".") && !value.split("@")[0].endsWith(".");
const escapeHtml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function validatePayload(input, now) {
  fields(input, ["kind", "period", "events", "checkpoint"]);
  if (!["security", "failed_attempts", "daily"].includes(input.kind) || !Array.isArray(input.events) ||
      (input.events.length < 1 && input.kind !== "daily") || input.events.length > 1000) throw problem("event_invalid");
  let sequence = 0;
  const ids = new Set();
  for (const e of input.events) {
    fields(e, EVENT_KEYS);
    if (!matches(UUID, e.id) || !integer(e.sequence) || e.sequence <= sequence || ids.has(e.id) ||
        !TYPES.has(e.type) || !OUTCOMES.has(e.outcome) || !integer(e.time) || e.time > now ||
        !ASSISTANTS.has(e.assistant) || typeof e.profile !== "string" ||
        !(e.profile === "none" || Object.hasOwn(AGENT_PROFILES, e.profile)) ||
        !Array.isArray(e.capabilities) || e.capabilities.length > CAPABILITIES.size ||
        e.capabilities.some((capability) => !CAPABILITIES.has(capability)) ||
        new Set(e.capabilities).size !== e.capabilities.length ||
        !matches(HEX, e.client_hash) || !matches(HEX, e.boundary_hash) ||
        !Array.isArray(e.tools) || e.tools.length > TOOLS.size ||
        e.tools.some((tool) => !TOOLS.has(tool)) || new Set(e.tools).size !== e.tools.length ||
        !(e.expires_at === null || integer(e.expires_at)) ||
        !(e.intent_hash === null || matches(HEX, e.intent_hash)) ||
        (e.profile === "none" && (e.tools.length > 0 || e.capabilities.length > 0)) ||
        e.tools.some((tool) => !e.capabilities.includes(tool.startsWith("brain_money_") ? "money:read" : "corpus:read"))) {
      throw problem("event_invalid");
    }
    ids.add(e.id); sequence = e.sequence;
  }
  if (input.kind === "security" && (input.events.length !== 1 || input.events[0].type === "ordinary_read")) {
    throw problem("event_invalid");
  }
  if (input.kind === "failed_attempts" && (input.events.length > 100 ||
      input.events.some((e) => e.type !== "login" || e.outcome !== "failure"))) throw problem("group_invalid");
  if (input.kind === "daily") {
    fields(input.period, ["start", "end"]);
    const { start, end } = input.period;
    if (!integer(start) || !integer(end) || start % 86_400_000 !== 0 || end - start !== 86_400_000 || end > now ||
        input.events.some((e) => e.type !== "ordinary_read" || e.time < start || e.time >= end)) {
      throw problem("daily_closed_period_required");
    }
  } else if (input.period !== null) throw problem("event_invalid");
  fields(input.checkpoint, CHECKPOINT_KEYS);
  return { kind: input.kind, period: input.period, events: input.events };
}

function render(receipt) {
  const payload = JSON.parse(receipt.payload_json), checkpoint = JSON.parse(receipt.checkpoint_json);
  const lines = ["Brain receipt", `Receipt: ${receipt.receipt_id}`];
  if (payload.kind === "daily") {
    lines.push(`Daily usage: ${new Date(payload.period.start).toISOString()} through ${new Date(payload.period.end).toISOString()} (end exclusive)`,
      `Ordinary reads: ${payload.events.length}`,
      payload.events.length ? `Event sequences: ${payload.events[0].sequence} through ${payload.events.at(-1).sequence}` : "No ordinary read events in this sealed interval.");
  }
  // Daily summaries contain no prompts, titles, snippets, figures or identifiers
  // from the corpus. The retained event map allows exact authorized tracing.
  if (payload.kind === 'recovery') {
    const e = payload.events[0];
    lines.push('Owner passkey recovery completed.', 'All previous passkeys, sessions and assistant authorizations were revoked.',
      'Event: ' + e.event_id + ' (sequence ' + checkpoint.sequence + ')', 'Time: ' + new Date(e.occurred_at).toISOString());
  }
  const displayed = ['daily', 'recovery'].includes(payload.kind) ? [] : payload.events;
  for (const e of displayed) {
    lines.push(`Event: ${e.id} (sequence ${e.sequence})`, `Time: ${new Date(e.time).toISOString()}`,
      `Action: ${e.type}; outcome: ${e.outcome}`, `Assistant: ${e.assistant}; client fingerprint: ${e.client_hash}`,
      `Profile: ${e.profile}; permitted capabilities: ${e.capabilities.join(", ") || "none"}`,
      `Connector read tools: ${e.tools.length ? e.tools.join(", ") : "none"}`,
      `Approved data boundary fingerprint: ${e.boundary_hash}`,
      `Expires: ${e.expires_at === null ? "not applicable" : new Date(e.expires_at).toISOString()}`);
  }
  lines.push("Signed checkpoint:", canonical(checkpoint));
  const text = lines.join("\n");
  return { subject: payload.kind === "daily" ? "Brain daily usage receipt" : "Brain security receipt",
    text, html: `<pre>${escapeHtml(text)}</pre>` };
}

export function createOwnerMailOutbox({ DB, ownerHash, brainHash, verifyCheckpoint, verifyAddressProof,
  clock = Date.now, uuid = () => crypto.randomUUID(), observeDecision = () => {}, verifyRecoveryCheckpoint = null } = {}) {
  if (!DB?.prepare || !DB?.batch || !matches(HEX, ownerHash) || !matches(HEX, brainHash) ||
      typeof verifyCheckpoint !== "function" || typeof verifyAddressProof !== "function" ||
      typeof clock !== "function" || typeof uuid !== "function" ||
      typeof observeDecision !== "function") throw problem("dependencies_required");
  const observe = (name) => {
    // Advisory counters carry only fixed decision names and cannot break work.
    try { observeDecision(name); } catch { /* optional metrics are not authority */ }
  };
  const statement = (sql, ...args) => DB.prepare(sql).bind(...args);
  const scope = [ownerHash, brainHash];
  const now = () => { const n = clock(); if (!integer(n)) throw problem("clock_invalid"); return n; };
  const address = () => statement("SELECT address, version FROM owner_mail_addresses WHERE owner_hash = ? AND brain_hash = ?", ...scope).first();
  const persist = async (statements) => {
    try { return await DB.batch(statements); } catch { throw problem("persistence_failed"); }
  };

  async function authenticate(input) {
    // Copy before crossing an async verifier so the caller cannot change signed
    // facts or recipients while verification is in flight.
    let copy;
    try { copy = structuredClone(input); } catch { throw problem("fields_invalid"); }
    if (copy?.kind === 'recovery') {
      fields(copy, ['kind', 'period', 'events', 'binding', 'checkpoint']);
      observe('recovery_checkpoint_binding');
      const payload = { kind: copy.kind, period: copy.period, events: copy.events, binding: copy.binding };
      const binding = copy.binding;
      if (typeof verifyRecoveryCheckpoint !== 'function' || binding?.owner_hash !== ownerHash || binding?.brain_hash !== brainHash ||
          binding.recipients?.length !== 2 || !email(binding.recipients[0]) || binding.recipients[1] !== 'help@financialbrain.ai' ||
          await verifyRecoveryCheckpoint(structuredClone(copy.checkpoint), structuredClone(payload)) !== true) throw problem('receipt_invalid');
      return { id: await digest(canonical({ event: payload.events[0].event_id, scope })),
        logicalKey: 'recovery:' + payload.events[0].event_id, payloadHash: await digest(canonical(payload)),
        payload, checkpoint: copy.checkpoint, time: now() };
    }
    observe("payload_validation");
    const time = now(), payload = validatePayload(copy, time), cp = copy.checkpoint;
    observe("checkpoint_binding");
    if (cp.version !== 1 || cp.owner_hash !== ownerHash || cp.brain_hash !== brainHash) throw problem("checkpoint_binding_invalid");
    if (!integer(cp.sequence) || cp.sequence < (payload.events.at(-1)?.sequence ?? 0) ||
        !matches(HEX, cp.chain_hash) || !matches(HEX, cp.receipt_hash) || !matches(HEX, cp.key_id) ||
        !integer(cp.issued_at) || cp.issued_at > time || payload.events.some((e) => e.time > cp.issued_at) ||
        !matches(SIGNATURE, cp.signature)) throw problem("checkpoint_invalid");
    observe("checkpoint_digest");
    const payloadHash = await digest(canonical(payload));
    if (payloadHash !== cp.receipt_hash) throw problem("checkpoint_digest_invalid");
    let authenticated = false;
    try { authenticated = await verifyCheckpoint(structuredClone(cp), structuredClone(payload)); } catch { /* sanitized below */ }
    // JOB 07's verifier must pin the audit key, prove chain membership, and for a
    // daily receipt prove a complete closed interval, not just a valid signature.
    if (authenticated !== true) throw problem("checkpoint_invalid");
    const logicalKey = payload.kind === "daily" ? `daily:${payload.period.start}`
      : `events:${payload.events.map((e) => e.id).join(",")}`;
    const id = await digest(canonical({ ownerHash, brainHash, logicalKey }));
    return { id, logicalKey, payloadHash, payload, checkpoint: cp, time };
  }

  function projection(receipt, recipients, guard = null) {
    const { id, logicalKey, payloadHash, payload, checkpoint, time } = receipt;
    const gate = guard ? " FROM owner_mail_address_changes WHERE owner_hash = ? AND brain_hash = ? AND operation_id = ?" : "";
    const gateArgs = guard ? [...scope, guard] : [];
    const commands = [statement(`INSERT INTO owner_mail_receipts
        (owner_hash, brain_hash, receipt_id, logical_key, payload_hash, payload_json, checkpoint_json, recipients_json, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?${gate}
        ON CONFLICT(owner_hash, brain_hash, logical_key) DO UPDATE SET
          payload_hash = CASE WHEN owner_mail_receipts.payload_hash = excluded.payload_hash
            THEN owner_mail_receipts.payload_hash ELSE NULL END`,
    ...scope, id, logicalKey, payloadHash, canonical(payload), canonical(checkpoint), canonical(recipients), time, ...gateArgs)];
    for (const e of payload.events) {
      commands.push(statement(`INSERT INTO owner_mail_events
          (owner_hash, brain_hash, event_id, sequence, receipt_id, event_json)
          SELECT ?, ?, ?, ?, ?, ?${gate}
          ON CONFLICT(owner_hash, brain_hash, event_id) DO UPDATE SET
            event_json = CASE WHEN owner_mail_events.event_json = excluded.event_json
              AND owner_mail_events.receipt_id = excluded.receipt_id THEN owner_mail_events.event_json ELSE NULL END`,
      ...scope, e.id, e.sequence, id, canonical(e), ...gateArgs));
    }
    commands.push(statement(`INSERT INTO owner_mail_outbox
        (owner_hash, brain_hash, receipt_id, recipient_slot, address, next_attempt_at, created_at, updated_at)
        SELECT r.owner_hash, r.brain_hash, r.receipt_id, CAST(j.key AS INTEGER), j.value, r.created_at, r.created_at, r.created_at
          FROM owner_mail_receipts r, json_each(r.recipients_json) j
          WHERE r.owner_hash = ? AND r.brain_hash = ? AND r.receipt_id = ?
          ${guard ? "AND EXISTS (SELECT 1 FROM owner_mail_address_changes WHERE owner_hash = ? AND brain_hash = ? AND operation_id = ?)" : ""}
        ON CONFLICT(owner_hash, brain_hash, receipt_id, recipient_slot) DO NOTHING`, ...scope, id, ...gateArgs));
    return commands;
  }

  async function enqueue(input) {
    const receipt = await authenticate(input);
    if (receipt.payload.events.some((e) => ["address_verified", "address_changed"].includes(e.type))) throw problem("address_proof_required");
    const current = await address();
    if (!current) throw problem("verified_address_required");
    await persist(projection(receipt, [current.address]));
    return { id: receipt.id };
  }

  async function changeAddress(input) {
    fields(input, ["intent", "proof", "receipt"]);
    const copy = structuredClone(input), { intent } = copy;
    fields(intent, INTENT_KEYS);
    const time = now();
    if (intent.version !== 1 || intent.owner_hash !== ownerHash || intent.brain_hash !== brainHash ||
        !email(intent.new_address) || !(intent.old_address === null || email(intent.old_address)) ||
        !integer(intent.address_version) || !matches(UUID, intent.nonce) || !matches(UUID, intent.event_id)) throw problem("address_binding_invalid");
    const requireFresh = () => {
      observe("address_freshness");
      const checkedAt = now();
      if (!integer(intent.issued_at) || !integer(intent.expires_at) || intent.issued_at > checkedAt ||
          checkedAt - intent.issued_at > FRESH_MS || intent.expires_at <= checkedAt ||
          intent.expires_at - intent.issued_at > FRESH_MS) throw problem("fresh_proof_required");
    };
    requireFresh();
    const receipt = await authenticate(copy.receipt), e = receipt.payload.events[0];
    if (receipt.payload.kind !== "security" || e.id !== intent.event_id || e.outcome !== "success" ||
        e.type !== (intent.old_address === null ? "address_verified" : "address_changed") ||
        e.intent_hash !== await digest(canonical(intent))) throw problem("address_binding_invalid");
    let proof;
    try { proof = await verifyAddressProof({ intent: structuredClone(intent), proof: copy.proof }); } catch { /* sanitized below */ }
    if (proof?.verified !== true || proof.userVerified !== true || proof.fullOwner !== true || proof.mailboxVerified !== true) {
      throw problem("address_proof_invalid");
    }
    const current = await address();
    if ((current?.address ?? null) !== intent.old_address || Number(current?.version ?? 0) !== intent.address_version ||
        current?.address === intent.new_address) throw problem("address_stale_or_replay");
    // Only the winning compare-and-set creates an operation guard. Every
    // subsequent write selects through it inside the same D1 transaction.
    const operation = uuid();
    if (!matches(UUID, operation)) throw problem("operation_invalid");
    const version = intent.address_version + 1;
    const commands = [statement(`INSERT INTO owner_mail_address_changes
        (owner_hash, brain_hash, operation_id, nonce, version, created_at)
        SELECT ?, ?, ?, ?, ?, ? WHERE
          (? = 0 AND NOT EXISTS (SELECT 1 FROM owner_mail_addresses WHERE owner_hash = ? AND brain_hash = ?)) OR
          EXISTS (SELECT 1 FROM owner_mail_addresses WHERE owner_hash = ? AND brain_hash = ? AND version = ? AND address = ?)`,
    ...scope, operation, intent.nonce, version, time, intent.address_version, ...scope, ...scope, intent.address_version, intent.old_address),
    statement(`INSERT INTO owner_mail_addresses (owner_hash, brain_hash, address, version, updated_at)
        SELECT ?, ?, ?, ?, ? FROM owner_mail_address_changes WHERE owner_hash = ? AND brain_hash = ? AND operation_id = ?
        ON CONFLICT(owner_hash, brain_hash) DO UPDATE SET address = excluded.address, version = excluded.version, updated_at = excluded.updated_at`,
    ...scope, intent.new_address, version, time, ...scope, operation),
    ...projection(receipt, intent.old_address === null ? [intent.new_address] : [intent.old_address, intent.new_address], operation)];
    requireFresh();
    const results = await persist(commands);
    if (Number(results[0]?.meta?.changes) !== 1) throw problem("address_stale_or_replay");
    return { changed: true, version, id: receipt.id };
  }

  async function drain({ send, limit = 50 } = {}) {
    if (typeof send !== "function" || !Number.isInteger(limit) || limit < 1 || limit > 100) throw problem("adapter_required");
    let attempted = 0;
    while (attempted < limit) {
      const time = now(), lease = uuid();
      if (!matches(UUID, lease)) throw problem("operation_invalid");
      let claimed;
      try {
        claimed = await statement(`UPDATE owner_mail_outbox SET state = 'sending', attempts = attempts + 1,
            lease_token = ?, lease_until = ?, updated_at = ?
          WHERE owner_hash = ? AND brain_hash = ? AND (receipt_id, recipient_slot) = (
            SELECT receipt_id, recipient_slot FROM owner_mail_outbox WHERE owner_hash = ? AND brain_hash = ?
              AND ((state IN ('pending', 'retry') AND next_attempt_at <= ?) OR (state = 'sending' AND lease_until <= ?))
            ORDER BY created_at, receipt_id, recipient_slot LIMIT 1)
          RETURNING *`, lease, time + LEASE_MS, time, ...scope, ...scope, time, time).first();
      } catch { throw problem("persistence_failed"); }
      if (!claimed) break;
      attempted++;
      const receipt = await statement(`SELECT * FROM owner_mail_receipts
        WHERE owner_hash = ? AND brain_hash = ? AND receipt_id = ?`, ...scope, claimed.receipt_id).first();
      if (!receipt) throw problem("persistence_failed");
      const key = await digest(canonical({ ownerHash, brainHash, id: claimed.receipt_id, slot: claimed.recipient_slot }));
      let outcome;
      try {
        const retained = await authenticate({ ...JSON.parse(receipt.payload_json), checkpoint: JSON.parse(receipt.checkpoint_json) });
        if (retained.id !== claimed.receipt_id || retained.payloadHash !== receipt.payload_hash) throw problem("receipt_invalid");
        if (retained.payload.kind === 'recovery' &&
            (canonical(retained.payload.binding.recipients) !== receipt.recipients_json ||
              retained.payload.binding.recipients[claimed.recipient_slot] !== claimed.address)) throw problem('receipt_invalid');
      } catch { outcome = { status: "receipt_invalid" }; }
      try {
        // The adapter must bound its own I/O and honor this stable identity.
        // Neither adapter exceptions nor provider text enter a durable receipt.
        if (!outcome) outcome = await send({ idempotencyKey: key, to: claimed.address, ...render(receipt) });
      } catch { outcome = { status: "transport_unknown" }; }
      const allowed = ["accepted", "delivered", "throttled", "rejected", "unknown", "transport_unknown", "receipt_invalid"];
      const status = allowed.includes(outcome?.status) ? outcome.status : "adapter_invalid";
      const completed = status === "accepted" || status === "delivered";
      const backoff = Math.min(86_400_000, 60_000 * 2 ** Math.min(10, claimed.attempts - 1));
      const retryAfter = integer(outcome?.retryAfterMs) ? Math.min(86_400_000, outcome.retryAfterMs) : 0;
      try {
        await statement(`UPDATE owner_mail_outbox SET state = ?, problem = ?, next_attempt_at = ?,
            lease_token = NULL, lease_until = NULL, updated_at = ?
          WHERE owner_hash = ? AND brain_hash = ? AND receipt_id = ? AND recipient_slot = ? AND lease_token = ?`,
        completed ? status : "retry", completed ? null : status,
        now() + Math.max(backoff, retryAfter), now(), ...scope, claimed.receipt_id, claimed.recipient_slot, lease).run();
      } catch { throw problem("persistence_failed"); }
    }
    return { attempted };
  }

  async function status() {
    const { results } = await statement(`SELECT state, COUNT(*) AS count FROM owner_mail_outbox
      WHERE owner_hash = ? AND brain_hash = ? GROUP BY state`, ...scope).all();
    const counts = { pending: 0, sending: 0, retrying: 0, accepted: 0, delivered: 0 };
    for (const row of results) counts[row.state === "retry" ? "retrying" : row.state] = Number(row.count);
    const last = await statement(`SELECT problem FROM owner_mail_outbox WHERE owner_hash = ? AND brain_hash = ?
      AND state = 'retry' ORDER BY updated_at DESC, receipt_id LIMIT 1`, ...scope).first();
    const message = counts.retrying ? "Receipt delivery delayed. Retained receipts will retry automatically."
      : counts.pending || counts.sending ? "Receipts are waiting for delivery."
        : counts.accepted ? "Receipts accepted by the sender; mailbox delivery is not confirmed."
          : "No receipts are waiting for delivery.";
    return { ...counts, problem: last?.problem ?? null, message };
  }

  return Object.freeze({ enqueue, changeAddress, drain, status });
}

// Called only by recoverySecurityBatch with its authenticated primary event and
// checkpoint. These statements JOIN the caller's commit; they never send mail.
export async function recoveryMailProjection({ DB, event, checkpoint, time, binding }) {
  if (event?.kind !== 'recovery' || event.action !== 'recovery_complete' || event.outcome !== 'committed' ||
      checkpoint?.stream !== 'primary' || !Number.isSafeInteger(checkpoint.sequence) ||
      !matches(HEX, checkpoint.hash) || !matches(HEX, checkpoint.mac)) throw problem('recovery_receipt_invalid');
  const current = { owner_hash: binding.owner_hash, brain_hash: binding.brain_hash,
    address: binding.recipients[0], version: binding.address_version };
  const scope = [current.owner_hash, current.brain_hash], recipients = binding.recipients;
  const payload = { kind: 'recovery', period: null, events: [event], binding };
  const id = await digest(canonical({ event: event.event_id, scope }));
  const statement = (sql, ...args) => DB.prepare(sql).bind(...args);
  // Recheck address/version in the commit. An address change racing recovery
  // must roll back the entire recovery, never snapshot an unverified recipient.
  return [statement(`INSERT INTO owner_mail_receipts
      (owner_hash, brain_hash, receipt_id, logical_key, payload_hash, payload_json, checkpoint_json, recipients_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT ? FROM owner_mail_addresses
        WHERE owner_hash=? AND brain_hash=? AND address=? AND version=?), ?)`,
    ...scope, id, `recovery:${event.event_id}`, await digest(canonical(payload)), canonical(payload),
    canonical(checkpoint), canonical(recipients), ...scope, current.address, current.version, time),
  statement(`INSERT INTO owner_mail_events (owner_hash, brain_hash, event_id, sequence, receipt_id, event_json)
    VALUES (?, ?, ?, ?, ?, ?)`, ...scope, event.event_id, checkpoint.sequence, id, canonical(event)),
  ...recipients.map((address, slot) => statement(`INSERT INTO owner_mail_outbox
      (owner_hash, brain_hash, receipt_id, recipient_slot, address, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ...scope, id, slot, address, time, time, time))];
}

/** Delivery-adapter interface (queue-only integration in this round):
 * send({ to, subject, text, html, idempotencyKey }) ->
 *   { status: 'accepted'|'delivered'|'throttled'|'rejected'|'unknown', retryAfterMs? }
 * Implementations must bound duration, use idempotencyKey across retries, and
 * authenticate the retained checkpoint before sending either recipient slot.
 * No implementation, scheduler, network request or sender is configured here.
 */

export async function recoveryMailIntent(DB, facts) {
  const { results: addresses = [] } = await DB.prepare('SELECT owner_hash, brain_hash, address, version FROM owner_mail_addresses').all();
  if (addresses.length !== 1 || !email(addresses[0].address) ||
      !matches(HEX, addresses[0].owner_hash) || !matches(HEX, addresses[0].brain_hash)) throw problem('verified_address_required');
  const current = addresses[0];
  const binding = { ...facts, owner_hash: current.owner_hash, brain_hash: current.brain_hash,
    address_version: current.version, recipients: [current.address, 'help@financialbrain.ai'] };
  return { binding, actor: await digest(canonical(binding)) };
}
