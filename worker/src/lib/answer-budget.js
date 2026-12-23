// answer-budget.js: one clock for one question.
//
// Field evidence, 2026-12-22: owners waited 40 to 120 seconds for an answer.
// The time went into single waits that had no end of their own: a database with
// one lane that was busy for 10 to 90 seconds, cost records written around every
// model call, all of up to fifty stored pages, one half of the search waiting
// for the other, and a second draft after a good first one.
//
// Every step below asks this clock whether its work can still help the owner.
// When it cannot, the owner gets the records that were found and one honest line.
//
// What must not bend:
// - A step that ran out of time is a FAILED step. It takes the same path as a
//   provider failure, so its gap, its notice and its lower confidence all stay.
// - The clock approves nothing. An unfinished check is never a passed check,
//   and a page that was not read is never shown.
// - D1 does not cancel a running statement. The clock only stops waiting for
//   it; it never starts the same read again beside it.
import { withBindings } from './worker-env.js';

const BUDGET = Symbol('answer budget');
const SECOND = 1000;

// Bank and scope reads that come before the documents. More than this counts
// against the written answer.
const FIRST_STEPS = 5 * SECOND;
// The note "an owner is asking" helps the next minute, not this question.
const ADMISSION = 2 * SECOND;
// Search has two halves, words and meaning. In a healthy Brain both take one to
// three seconds. After this, one half with records is enough to go on, and there
// is still time to write and check an answer from it.
const ONE_HALF_IS_ENOUGH = 8 * SECOND;
// With no record yet, waiting is still the best chance: of ten searches on the
// busy field database, six came through after 24 to 38 seconds.
const SEARCH_ENDS = 38 * SECOND;
const EVERY_SEARCH_ENDS = 44 * SECOND;
const SECOND_SEARCH = 5 * SECOND;
const AFTER_SEARCH = 3 * SECOND;
// Stored pages are read best match first, so a late page is a weaker match. A
// healthy Brain has read all fifty well before this moment.
const PAGES_END = 8 * SECOND;
// An answer uses twelve of them. After a late search those twelve are enough:
// waiting for the others would leave no time to write.
const ANSWER_PAGES = 12;
// A plain search writes no answer. It shows every record it found.
const SEARCH_PAGES_END = 12 * SECOND;
const PAGES_AT_LEAST = 4 * SECOND;
const FIRST_PAGE = 8 * SECOND;
const SIDE_READ = 3 * SECOND;
// Measured on 26 answers: a draft takes 5 to 11 seconds, a check 5 to 12. Both
// together are usually done after 22. A step may start while it is more likely
// than not to be done in time.
const WRITTEN_BY = 28 * SECOND;
// A draft that left out its sources cannot pass the check, so a second one is
// worth a few seconds more. It was the difference between an answer and none.
const REWRITTEN_BY = 32 * SECOND;
const DRAFT_TAKES = 7.5 * SECOND;
const CHECK_TAKES = 8.5 * SECOND;
// Today's AI spending is read during the search. This is for a read that is
// still not back when the writing starts.
const SPEND_READ = 3 * SECOND;
// Everything together. The local connection waits longer than this, so the
// owner gets this Brain's own words instead of a broken connection.
const ROUTE_ENDS = 55 * SECOND;

export const ANSWER_TIME_GAP = 'answer_time_limit';
export const RECORDS_IN_TIME_LINE = 'This was taking too long, so here are the best matching records I found so far. ' +
  'I have not double-checked them yet.';
export const BUSY_BRAIN_LINE = 'Your Brain is busy right now and could not finish looking. ' +
  'That does not mean there is nothing there. Please ask again in a few minutes.';

export class AnswerTimeError extends Error {
  constructor() {
    super('This step used up its share of the answer.');
    this.name = 'AnswerTimeError';
    this.code = 'QUERY_DEADLINE';
  }
}

export function withAnswerBudget(env, startedAt = Date.now()) {
  return withBindings(env, { [BUDGET]: { startedAt, writtenBy: WRITTEN_BY, reading: false, writing: false } });
}

export const hasAnswerBudget = env => Boolean(env?.[BUDGET]);

/** Wait for one step until a moment. A result that comes later is ignored. */
export async function waitUntil(until, run, fallback) {
  const late = () => {
    if (fallback === undefined) throw new AnswerTimeError();
    return fallback;
  };
  const ms = until - Date.now();
  if (ms <= 0) return late();
  let timer;
  try {
    return await Promise.race([run(), new Promise((resolve, reject) => {
      timer = setTimeout(() => { try { resolve(late()); } catch (error) { reject(error); } }, ms);
    })]);
  } finally { clearTimeout(timer); }
}

/** Advisory: the question goes on whether or not the note was written. */
export const waitForAdmission = admission => waitUntil(Date.now() + ADMISSION, () => admission, null);

/** A read that explains the answer but does not find it. */
export function sideRead(env, run, fallback) {
  const budget = env[BUDGET];
  return budget ? waitUntil(Math.max(budget.startedAt + PAGES_END, Date.now() + SIDE_READ), run, fallback) : run();
}

/** Start a read whose result joins the finished answer, while it is written. */
export function readMeanwhile(env, run) {
  const budget = env[BUDGET];
  if (budget) budget.meanwhile = run().catch(() => null);
}
export const readDuringWriting = env => env[BUDGET]?.meanwhile;

export async function wholeRoute(env, run) {
  const budget = env[BUDGET];
  if (!budget) return run();
  try { return await waitUntil(budget.startedAt + ROUTE_ENDS, run); } catch (error) {
    if (error instanceof AnswerTimeError) budget.reading = true;
    throw error;
  }
}

// Many reads that share one end, where the end can move closer once the first
// useful result is in. The timer lives only while something waits.
function sharedWait(budget, endsAt) {
  const waiting = new Set();
  let timer;
  const arm = () => {
    clearTimeout(timer);
    if (waiting.size) timer = setTimeout(() => {
      if (Date.now() < endsAt()) return arm();
      for (const stop of waiting) stop(late());
    }, Math.max(0, endsAt() - Date.now()));
  };
  const late = () => { budget.reading = true; return new AnswerTimeError(); };
  const run = start => Date.now() >= endsAt() ? Promise.reject(late())
    : new Promise((resolve, reject) => {
      waiting.add(reject);
      arm();
      const settle = finish => value => { waiting.delete(reject); arm(); finish(value); };
      (async () => start())().then(settle(resolve), settle(reject));
    });
  return { run, arm };
}

/** The clock of one search. `run` is null when nobody set a budget. */
export function searchClock(env) {
  const budget = env[BUDGET];
  if (!budget) return { run: null, found() {}, halvesDone() {} };
  const started = Date.now();
  const end = Math.min(started + SEARCH_ENDS, Math.max(budget.startedAt + EVERY_SEARCH_ENDS, started + SECOND_SEARCH));
  let some = false, after = null;
  const wait = sharedWait(budget, () => after ?? (some ? Math.min(end, started + ONE_HALF_IS_ENOUGH) : end));
  return {
    run: wait.run,
    found(rows) { if (rows?.length && !some) { some = true; wait.arm(); } },
    halvesDone() { after = Math.max(started + ONE_HALF_IS_ENOUGH, Date.now() + AFTER_SEARCH); },
  };
}

/** Limits for reading stored pages, or undefined when nobody set a budget. */
export function pageReads(env, everyPage = false) {
  const budget = env[BUDGET];
  if (!budget) return undefined;
  const started = Date.now();
  const end = Math.max(budget.startedAt + (everyPage ? SEARCH_PAGES_END : PAGES_END), started + PAGES_AT_LEAST);
  const timeToWrite = end <= budget.startedAt + WRITTEN_BY - CHECK_TAKES - DRAFT_TAKES - SECOND;
  const enough = everyPage || timeToWrite ? Infinity : ANSWER_PAGES;
  let read = 0;
  const wait = sharedWait(budget, () => read >= enough ? started
    : read ? end : Math.max(end, started + FIRST_PAGE));
  return load => wait.run(async () => {
    const page = await load();
    if (page?.results?.length) { read++; wait.arm(); }
    return page;
  });
}

/** The writing starts here. Earlier bank and scope reads get a fair share. */
export function startDocumentClock(env) {
  const budget = env[BUDGET];
  if (budget) budget.startedAt = Math.min(Date.now(), budget.startedAt + FIRST_STEPS);
}

// Today's AI spending is one read per question. A busy database gets no second
// copy of a read that is still on its way.
const spendingRead = (budget, read) =>
  budget.spending ??= read().finally(() => { budget.spending = null; });
export const earlySpendRead = env => ({ spendRead: read => spendingRead(env[BUDGET], read) });

/**
 * How long may this model call take, and may it still start? A call that is
 * stopped halfway costs the owner money and helps nobody.
 */
export function modelCallTimes(env, stage, takes) {
  const budget = env[BUDGET];
  if (!budget) return undefined;
  const checking = stage === 'verifier_llm';
  const endsAt = budget.startedAt + budget.writtenBy - (checking ? 0 : CHECK_TAKES);
  const startBy = endsAt - (takes ?? (checking ? CHECK_TAKES : DRAFT_TAKES));
  if (Date.now() > startBy) return stopWriting(env);
  return {
    // Waited for once. If it was too slow for the draft, the check goes on with
    // the small allowance at once.
    async spendRead(read) {
      const wait = budget.spending && budget.spendingIsSlow ? 0 : SPEND_READ;
      try { return await waitUntil(Math.min(endsAt, Date.now() + wait), () => spendingRead(budget, read)); } catch (error) {
        if (error instanceof AnswerTimeError) budget.spendingIsSlow = true;
        throw error;
      }
    },
    start() { if (Date.now() > startBy) throw new AnswerTimeError(); },
    left: () => Math.max(1, endsAt - Date.now()),
    wait: run => waitUntil(endsAt, run),
    ended: error => error instanceof AnswerTimeError || Date.now() >= endsAt,
  };
}

/** Record that the written answer was given up for time, and leave the step. */
export function stopWriting(env) {
  env[BUDGET].writing = true;
  throw new AnswerTimeError();
}

export const writingStopped = env => env[BUDGET]?.writing === true;
/** Nothing came back because a read ran out of time or both searches failed. */
export const couldNotLook = (env, degradedReason) =>
  Boolean(env[BUDGET]) && (env[BUDGET].reading || degradedReason === 'bounded-keyword-recovery-failed');

/** Is there time for another draft that takes as long as the last one, and its check? */
export function timeForAnotherDraft(env, lastDraftMs) {
  const budget = env[BUDGET];
  if (!budget) return true;
  if (Date.now() + lastDraftMs + CHECK_TAKES > budget.startedAt + REWRITTEN_BY) return false;
  budget.writtenBy = REWRITTEN_BY;
  return true;
}
