/** Pure source evidence projection. Null means unknown, never a manufactured zero. */
const SOURCE_IDS = Object.freeze(['folder', 'drive', 'gmail', 'calendar']);
const count = value => value === null || value === undefined ? null :
  Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const coverageOf = value => value && date(value.from) && date(value.through) && value.from <= value.through ?
  { from: value.from, through: value.through } : null;

export function inspectInstallerSources(evidence = []) {
  if (!Array.isArray(evidence)) throw new TypeError('SOURCE_ID evidence must be an array');
  const byId = new Map();
  for (const row of evidence) {
    if (!row || !SOURCE_IDS.includes(row.sourceId) || byId.has(row.sourceId)) {
      throw new TypeError('SOURCE_ID unknown or duplicate source');
    }
    if (typeof row.selected !== 'boolean') throw new TypeError('SOURCE_SELECTION expected boolean');
    byId.set(row.sourceId, row);
  }
  return SOURCE_IDS.map(sourceId => {
    const input = byId.get(sourceId) ?? { selected: false };
    const raw = ['accepted', 'stored', 'queryVisible', 'remaining'].map(key => count(input[key]));
    const [accepted, stored, queryVisible, remaining] = raw.map(value => value ?? null);
    const coverage = coverageOf(input.coverage);
    const selected = input.selected === true;
    const state = { sourceId, selected, phase: 'not-selected', accepted, stored, queryVisible,
      coverage, remaining, reasonCode: 'not-selected' };
    const set = (phase, reasonCode) => Object.assign(state, { phase, reasonCode });
    if (!selected) return state;
    if (raw.includes(undefined) || (stored !== null && accepted !== null && stored > accepted) ||
        (queryVisible !== null && stored !== null && queryVisible > stored)) {
      return set('needs-help', 'invalid-evidence');
    }
    if (input.unavailable === true) return set('needs-help', 'unavailable');
    if (input.approval !== 'approved') return set('awaiting-approval', 'approval-required');
    if (input.loading === true) return set('loading', 'loading');
    if (accepted === 0 && stored === 0 && queryVisible === 0 && remaining === 0) return set('partial', 'empty');
    if (remaining !== null && remaining > 0) return set('partial', 'remaining');
    if (raw.includes(null) || !coverage) return set('partial', 'unknown-coverage');
    if (stored !== accepted || queryVisible !== stored) return set('partial', 'not-query-visible');
    return set('checked', 'checked');
  });
}
