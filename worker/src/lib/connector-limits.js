// Offline integration component. No route imports this module. MAIN must bind
// immutable grants/scopes, metered stage adapters and durable audit first.
// Never turn a quota into permission to read, or store evidence in this ledger.
export const CONNECTOR_LIMIT_SCHEMA = `CREATE TABLE IF NOT EXISTS connector_limit_state (
  owner_key TEXT PRIMARY KEY NOT NULL CHECK(length(owner_key)=64 AND owner_key NOT GLOB '*[^0-9a-f]*'),
  revision INTEGER NOT NULL CHECK(revision>0),
  state_json TEXT NOT NULL CHECK(json_valid(state_json) AND length(state_json)<=1048576)
);`;

const LANES = ['shared', 'direct'];
const SPEND = ['requests', 'responseBytes', 'disclosureBytes', 'database', 'search', 'model'];
const WORK = ['database', 'search', 'model'];
const HASH = /^[0-9a-f]{64}$/;
const validHash = value => typeof value === 'string' && HASH.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const bounded = value => integer(value) && value <= 1_000_000_000;
const zero = () => Object.fromEntries(SPEND.map(k => [k, 0]));

export class ConnectorLimitError extends Error {
  constructor(code) { super(code); this.name = 'ConnectorLimitError'; this.code = code; }
}
const fail = code => { throw new ConnectorLimitError(code); };

function checkedPolicy(input) {
  if (!integer(input?.windowMs) || input.windowMs < 1000 || input.windowMs > 86_400_000 ||
      !integer(input.retentionWindows) || input.retentionWindows < 2 || input.retentionWindows > 8 ||
      !integer(input.maxRecords) || input.maxRecords < 1 || input.maxRecords > 512) fail('invalid_policy');
  const policy = {windowMs:input.windowMs, retentionWindows:input.retentionWindows, maxRecords:input.maxRecords};
  for (const lane of LANES) {
    policy[lane] = {};
    for (const level of ['owner','grant']) {
      const limits = input[lane]?.[level];
      if (![...SPEND,'concurrency'].every(k => bounded(limits?.[k]))) fail('invalid_policy');
      policy[lane][level] = Object.fromEntries([...SPEND,'concurrency'].map(k => [k,limits[k]]));
    }
  }
  // This is an evidence-reuse reserve, not a second model/search budget that
  // background expansion can label as foreground. Metering overhead is outside
  // these application units and cannot be promised free by application code.
  if (WORK.some(k => policy.direct.owner[k] || policy.direct.grant[k])) fail('invalid_policy');
  return policy;
}

function checkedPlan(input) {
  if (!['ownerKey','requestKey','fingerprint','grantKey','scopeKey'].every(k => validHash(input?.[k])) ||
      !integer(input.authorizationEpoch) ||
      !LANES.includes(input.lane) || typeof input.directOwner !== 'boolean' ||
      !bounded(input.responseBytes) || !bounded(input.disclosureBytes)) fail('invalid_plan');
  // Explicit projection prevents prompts, titles and arbitrary caller fields
  // reaching durable quota storage. These values come from server context,
  // never a tool argument or an assistant-supplied scope/foreground flag.
  return Object.fromEntries(['ownerKey','authorizationEpoch','requestKey','fingerprint','grantKey','scopeKey','lane','directOwner',
    'responseBytes','disclosureBytes'].map(k => [k,input[k]]));
}

function countersValid(value) { return value && SPEND.every(k => bounded(value[k])); }

function stateValid(state, policyText, policy, ownerKey) {
  if (state?.version !== 1 || state.policy !== policyText || !integer(state.lastNow) ||
      !Array.isArray(state.windows) || !state.records || Array.isArray(state.records) ||
      Object.keys(state.records).length > policy.maxRecords * 2 ||
      state.windows.length > policy.maxRecords * 2 + policy.retentionWindows) return false;
  const windows = new Set();
  for (const window of state.windows) {
    if (!window || !integer(window.start) || window.start % policy.windowMs || windows.has(window.start)) return false;
    windows.add(window.start);
    for (const lane of LANES) {
      const bucket = window.lanes?.[lane];
      if (!countersValid(bucket?.owner) || !bucket.grants || Array.isArray(bucket.grants) ||
          Object.entries(bucket.grants).some(([key,counters]) => !validHash(key) || !countersValid(counters))) return false;
    }
  }
  for (const [key,record] of Object.entries(state.records)) {
    if (!validHash(key) || record?.ownerKey !== ownerKey || !integer(record.authorizationEpoch) ||
        !integer(record.reservationRevision) || record.reservationRevision < 1 ||
        !validHash(record.grantKey) || !validHash(record.scopeKey) || !validHash(record.fingerprint) ||
        !LANES.includes(record.lane) || typeof record.directOwner !== 'boolean' ||
        (record.lane === 'direct' && !record.directOwner) ||
        !['active','settled','cancelled'].includes(record.status) || !integer(record.inFlight) || record.inFlight > 3_000_000_000 ||
        (record.status !== 'active' && record.inFlight !== 0) ||
        (record.status === 'active' ? record.closedStart !== null :
          !integer(record.closedStart) || record.closedStart < record.start || record.closedStart % policy.windowMs) ||
        !windows.has(record.start) || !bounded(record.responseBytes) || !bounded(record.disclosureBytes) ||
        !state.windows.find(w => w.start === record.start).lanes[record.lane].grants[record.grantKey]) return false;
  }
  return true;
}

function sweep(state, start, policy) {
  const cutoff = start - (policy.retentionWindows - 1) * policy.windowMs;
  for (const [key,record] of Object.entries(state.records)) {
    if (record.status !== 'active' && record.closedStart < cutoff) delete state.records[key];
  }
  const held = new Set(Object.values(state.records).map(r => r.start));
  state.windows = state.windows.filter(w => w.start >= cutoff || held.has(w.start));
}

function windowFor(state, start) {
  let window = state.windows.find(w => w.start === start);
  if (!window) {
    window = {start,lanes:Object.fromEntries(LANES.map(l => [l,{owner:zero(),grants:{}}]))};
    state.windows.push(window);
  }
  return window;
}

/**
 * One row per owner makes every owner/grant/lane transition one conditional SQL
 * mutation. Separate per-grant rows followed by an owner update would overspend
 * across concurrent grants. A rejected CAS retries the whole decision, never
 * the paid callback. No process-local mutex or module-level request state.
 *
 * Provision CONNECTOR_LIMIT_SCHEMA through MAIN's reviewed migration, never at
 * request time. Keys are opaque hashes, not credentials or raw identities.
 */
export function createConnectorLimits({DB, ownerKey, policy:inputPolicy, now = Date.now}) {
  if (!DB?.prepare || !validHash(ownerKey) || typeof now !== 'function') fail('invalid_store');
  const policy = checkedPolicy(inputPolicy), policyText = JSON.stringify(policy);

  async function transition(change) {
    for (let attempt=0;attempt<64;attempt++) {
      let row;
      try {
        row = await DB.prepare('SELECT revision,state_json FROM connector_limit_state WHERE owner_key=?1')
          .bind(ownerKey).first();
      } catch { fail('limit_store_unavailable'); }
      const time = now();
      if (!integer(time)) fail('invalid_clock');
      const start = Math.floor(time / policy.windowMs) * policy.windowMs;
      let state;
      try { state = row ? JSON.parse(row.state_json) :
        {version:1,policy:policyText,lastNow:time,windows:[],records:{}}; }
      catch { fail('limit_state_invalid'); }
      if (!stateValid(state,policyText,policy,ownerKey) || (row && (!integer(row.revision) || row.revision < 1))) fail('limit_state_invalid');
      if (time < state.lastNow) fail('clock_regressed');
      sweep(state,start,policy);
      const result = change(state,start,row?.revision || 0);
      if (result.readOnly) return result.value;
      state.lastNow = time;
      const serialized = JSON.stringify(state);
      if (serialized.length > 1_048_576) fail('limit_state_capacity');
      let changed;
      try {
        changed = await DB.prepare(`INSERT INTO connector_limit_state(owner_key,revision,state_json)
          VALUES (?1,1,?2) ON CONFLICT(owner_key) DO UPDATE SET
          revision=connector_limit_state.revision+1,state_json=excluded.state_json
          WHERE connector_limit_state.revision=?3 RETURNING revision`)
          .bind(ownerKey,serialized,row?.revision || 0).first();
      } catch { fail('limit_store_unavailable'); }
      if (changed) return result.value;
    }
    fail('limit_store_contended');
  }

  const active = (state,plan,reservationRevision) => {
    const record = state.records[plan.requestKey];
    if (!record || record.reservationRevision !== reservationRevision || record.status !== 'active') fail('reservation_closed');
    return record;
  };
  const buckets = (state,record) => {
    const bucket = state.windows.find(w => w.start === record.start).lanes[record.lane];
    return [bucket.owner,bucket.grants[record.grantKey]];
  };

  // A logical request key may be reused after terminal retention expires. Its
  // owner-row CAS revision distinguishes that new reservation even when every
  // plan field is identical, so an old in-memory lease cannot operate on it.
  function leaseFor(plan,reservationRevision) {
    return Object.freeze({
      async work(kind, units, run) {
        if (!WORK.includes(kind) || !bounded(units) || units < 1 || typeof run !== 'function') fail('invalid_work');
        await transition((state,start) => {
          const record = active(state,plan,reservationRevision);
          if (record.start !== start) fail('window_changed');
          const [owner,grant] = buckets(state,record);
          if (owner[kind] + units > policy[record.lane].owner[kind] ||
              grant[kind] + units > policy[record.lane].grant[kind]) fail('limit_' + kind);
          owner[kind] += units; grant[kind] += units; record.inFlight++;
          return {value:true};
        });
        try { return await run(); }
        finally {
          // A failed/unknown provider call is still spent. Never refund paid
          // units or free concurrency while a callback could still be running.
          await transition(state => {
            const record = active(state,plan,reservationRevision); record.inFlight--;
            return {value:true};
          });
        }
      },
      async finish({responseBytes,disclosureBytes}) {
        if (!bounded(responseBytes) || !bounded(disclosureBytes) ||
            responseBytes > plan.responseBytes || disclosureBytes > plan.disclosureBytes) fail('output_reservation_exceeded');
        return transition((state,start) => {
          const record = state.records[plan.requestKey];
          if (record?.reservationRevision !== reservationRevision) fail('reservation_closed');
          if (record?.status === 'settled' && record.responseBytes === responseBytes && record.disclosureBytes === disclosureBytes)
            return {readOnly:true,value:{already:true}};
          active(state,plan,reservationRevision);
          if (record.inFlight) fail('work_running');
          for (const bucket of buckets(state,record)) {
            bucket.responseBytes -= record.responseBytes - responseBytes;
            bucket.disclosureBytes -= record.disclosureBytes - disclosureBytes;
          }
          Object.assign(record,{status:'settled',responseBytes,disclosureBytes,closedStart:start});
          return {value:{settled:true}};
        });
      },
      async cancel() {
        return transition((state,start) => {
          const record = state.records[plan.requestKey];
          if (record?.reservationRevision !== reservationRevision) fail('reservation_closed');
          if (record && record.status !== 'active') return {readOnly:true,value:{already:true}};
          active(state,plan,reservationRevision);
          if (record.inFlight) fail('work_running');
          for (const bucket of buckets(state,record)) {
            bucket.responseBytes -= record.responseBytes; bucket.disclosureBytes -= record.disclosureBytes;
          }
          Object.assign(record,{status:'cancelled',responseBytes:0,disclosureBytes:0,closedStart:start});
          return {value:{cancelled:true}};
        });
      },
    });
  }

  return Object.freeze({async reserve(input) {
    const plan = checkedPlan(input);
    if (plan.ownerKey !== ownerKey) fail('invalid_plan');
    if (plan.lane === 'direct' && !plan.directOwner) return {allowed:false,reason:'direct_owner_required'};
    return transition((state,start,revision) => {
      const previous = state.records[plan.requestKey];
      if (previous) {
        const same = ['ownerKey','authorizationEpoch','fingerprint','scopeKey','grantKey','lane','directOwner'].every(k => previous[k] === plan[k]);
        return {readOnly:true,value:{allowed:false,reason:same?'duplicate':'request_mismatch',status:previous.status}};
      }
      if (Object.values(state.records).filter(r => r.lane === plan.lane).length >= policy.maxRecords)
        return {readOnly:true,value:{allowed:false,reason:'limit_records'}};
      const bucket = windowFor(state,start).lanes[plan.lane];
      const grant = bucket.grants[plan.grantKey] || zero();
      const records = Object.values(state.records).filter(r => r.lane === plan.lane && r.status === 'active');
      if (records.length >= policy[plan.lane].owner.concurrency ||
          records.filter(r => r.grantKey === plan.grantKey).length >= policy[plan.lane].grant.concurrency)
        return {readOnly:true,value:{allowed:false,reason:'limit_concurrency'}};
      const additions = {requests:1,responseBytes:plan.responseBytes,disclosureBytes:plan.disclosureBytes};
      for (const [kind,units] of Object.entries(additions)) {
        if (bucket.owner[kind] + units > policy[plan.lane].owner[kind] || grant[kind] + units > policy[plan.lane].grant[kind])
          return {readOnly:true,value:{allowed:false,reason:'limit_' + kind}};
      }
      for (const [kind,units] of Object.entries(additions)) { bucket.owner[kind] += units; grant[kind] += units; }
      bucket.grants[plan.grantKey] = grant;
      const {requestKey,...record} = plan;
      const reservationRevision = revision + 1;
      state.records[requestKey] = {...record,reservationRevision,start,status:'active',inFlight:0,closedStart:null};
      return {value:{allowed:true,lease:leaseFor(plan,reservationRevision)}};
    });
  }});
}
