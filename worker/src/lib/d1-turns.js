import { isD1Busy } from './d1-busy.js';
import { withBindings } from './worker-env.js';

export function resilientEnv(env) {
  return withBindings(env, { get DB() { return resilientDB(env.DB); } });
}

// Remove only our retry wrapper, preserving distinct D1 sessions.
const unwrapped = new WeakMap();
export function d1SessionIdentity(db) {
  return unwrapped.get(db) ?? db;
}

// A caller with its own query plan and attempt budget must see the first refusal.
export function singleAttemptEnv(env) {
  return withBindings(env, { get DB() { return d1SessionIdentity(env.DB); } });
}

export async function waitForD1(minMs, maxMs, { deadline = Infinity,
  sleep = ms => new Promise(r => setTimeout(r, ms)), random = Math.random, now = Date.now } = {}) {
  const delay = minMs + Math.floor(random() * (maxMs - minMs + 1));
  if (now() + delay >= deadline) return false;
  await sleep(delay);
  return now() < deadline;
}

// Keep the original error for the route's own recovery or Retry-After decision.
// D1 may already have retried internally. Do not replay a write on an ambiguous
// acknowledgement, or replace a slow in-flight call with a concurrent copy.
export async function retryD1(call, { sleep, random, now = Date.now } = {}) {
  const deadline = now() + 1600;
  for (let attempt = 0; ; attempt++) {
    try { return await call(); } catch (error) {
      if (!isD1Busy(error) && !/\b(?:overloaded|too many resources)\b/i.test(error?.message ?? '')) throw error;
      let overload = false;
      for (let cause = error, i = 0; cause && i < 4; cause = cause.cause, i++) {
        if (String(cause.code) === '7429' || /\b7429\b/.test(cause.message || '')) overload = true;
      }
      console.warn(JSON.stringify({event:'d1_pressure',code:overload ? 7429 : 'busy',attempt:attempt+1}));
      if (attempt >= 2) throw error;
      const min = attempt ? 500 : 200;
      if (!await waitForD1(min, 2 * min - 1, { sleep, random, now, deadline })) throw error;
    }
  }
}

// Conservative classification for application SQL. Exclude mixed batches,
// DDL, PRAGMAs, and CTE writes. False negatives cost a retry, never a write.
const readOnly = sql => /^\s*(SELECT|WITH)\b/i.test(sql) &&
  !/\b(INSERT|UPDATE|DELETE|REPLACE\s+INTO|CREATE|DROP|ALTER)\b|;\s*\S/i.test(sql);
const wrappers = new WeakMap();
export function resilientDB(db) {
  if (!db?.prepare) return db;
  if (wrappers.has(db)) return wrappers.get(db);
  const originals = new WeakMap();
  function wrap(statement) {
    const proxy = new Proxy(statement, { get(target, key) {
      const value = target[key];
      if (typeof value !== 'function') return value;
      if (key === 'bind') return (...args) => wrap(target.bind(...args));
      if (['all','first','raw','run'].includes(key)) {
        return (...args) => retryD1(() => value.apply(target, args));
      }
      return value.bind(target);
    } });
    originals.set(proxy, statement);
    return proxy;
  }
  const proxy = new Proxy(db, { get(target, key) {
    if (key === 'prepare') return sql => {
      const stmt = target.prepare(sql);
      return readOnly(sql) ? wrap(stmt) : stmt;
    };
    if (key === 'batch' && target.batch) return statements => {
      const raw = statements.map(s => originals.get(s) ?? s);
      const call = () => target.batch(raw);
      return statements.every(s => originals.has(s)) ? retryD1(call) : call();
    };
    if (key === 'withSession' && target.withSession) {
      return (...args) => resilientDB(target.withSession(...args));
    }
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  wrappers.set(db, proxy);
  wrappers.set(proxy, proxy);
  unwrapped.set(proxy, db);
  return proxy;
}

// Give the reads of one step an end. `run` starts a read and stops waiting for
// it when the time is up; the statement itself keeps its lane.
export function limitedEnv(env, run) {
  if (!run) return env;
  const db = env.DB, index = env.VECTORIZE;
  const originals = new WeakMap();
  const wrap = statement => {
    const proxy = new Proxy(statement, { get(target, key) {
      const value = target[key];
      if (typeof value !== 'function') return value;
      if (key === 'bind') return (...args) => wrap(target.bind(...args));
      return ['all', 'first', 'raw', 'run'].includes(key)
        ? (...args) => run(() => value.apply(target, args)) : value.bind(target);
    } });
    originals.set(proxy, statement);
    return proxy;
  };
  const limited = (target, calls) => new Proxy(target, { get(object, key) {
    const value = object[key];
    if (typeof value !== 'function') return value;
    return Object.hasOwn(calls, key) ? calls[key] : value.bind(object);
  } });
  const DB = db?.prepare ? limited(db, {
    prepare: sql => wrap(db.prepare(sql)),
    batch: list => run(() => db.batch(list.map(statement => originals.get(statement) ?? statement))),
  }) : db;
  if (DB !== db) unwrapped.set(DB, d1SessionIdentity(db));
  return withBindings(env, { DB, ...(index ? { VECTORIZE: limited(index, {
    query: (...args) => run(() => index.query(...args)),
  }) } : {}) });
}

// A single primary statement orders admissions across isolates. A finish
// probe and a background start cannot both win the same database minute.
// Stale reservations need no cleanup. Never log SQL, identity or content.
export async function admitD1(env, kind) {
  if (env.D1_TURNS !== 'on' || env.STORAGE !== 'd1' ||
      env.VECTOR_DRAIN_MODE === 'paused-for-upgrade') return true;
  try {
    const query = kind === 'interactive'
      ? "UPDATE d1_turn SET quiet_until=max(quiet_until,unixepoch()+30) WHERE id=1 RETURNING id"
      : `UPDATE d1_turn SET minute=CAST(unixepoch()/60 AS INTEGER), role=?1
         WHERE id=1 AND (minute<>CAST(unixepoch()/60 AS INTEGER) OR role=?1)
           AND (?1='finish' OR quiet_until<=unixepoch()) RETURNING id`;
    // Coordination always uses the primary, even inside an owner read session.
    const db = env.D1_COOLDOWN_KEY ?? env.DB;
    const stmt = db.prepare(query);
    const row = await (kind === 'interactive' ? stmt : stmt.bind(kind)).first();
    if (row?.id === 1) return true;
    if (kind === 'finish') {
      // A per-minute cron could otherwise win every retry. Hold the next
      // minute for the installer without admitting the current observation.
      await db.prepare('UPDATE d1_turn SET quiet_until=max(quiet_until,(CAST(unixepoch()/60 AS INTEGER)+2)*60) WHERE id=1').run();
    }
  } catch { console.warn('D1 turn unavailable'); }
  // Coordination failure must not turn a readable Brain into an outage.
  return kind === 'interactive';
}
