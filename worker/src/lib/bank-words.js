import { bankCurrentCheck } from './bank-current.js';

// The one place that decides what an owner reads about a bank: the Banks list,
// Your connections, Home and the Connect page all show these words. Presentation
// only: the server's health, the money warnings and bankCurrentCheck stay the
// authority, and only bankCurrentCheck may call a bank up to date.
//
// Each row says what is fine, then the one thing that is not, then whether the
// owner has to do something. Codes, UTC and compared numbers go to `details`.

/** One time in the owner's own zone: "today at 8:15 AM", "yesterday at ...", "Dec 21 at ...".
 * Keep this function self-contained: the connect page embeds it. */
export function bankTime(stamp, now, timeZone) {
  const at = new Date(stamp);
  if (!stamp || !Number.isFinite(at.getTime())) return null;
  let zone = timeZone && timeZone !== 'UTC' ? timeZone : undefined;
  // The server sends UTC when no zone is saved. The browser knows a better one.
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { zone = undefined; }
  const day = ms => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(at).replace(/\s/g, ' ');
  const own = day(at.getTime()), today = day(now);
  const before = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  const date = own === today ? 'today' : own === before ? 'yesterday' : new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric',
    ...(own.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }) }).format(at);
  return date + ' at ' + clock;
}

/** The state and words of one bank. Self-contained like bankTime; the connect page passes both helpers in.
 * paused: an update of the Brain is not finished. canChange: bank changes work on this page.
 * attention: the server lists this bank, so it can never read "Up to date". */
export function bankOwnerWords(bank, { now, timeZone, provider = 'plaid', paused = false, canChange = true, attention = false }, currentCheck, timeWords) {
  const HOUR = 3600000, TWO_DAYS = 48 * HOUR, SAFE = 'Your saved records are safe.', NOTHING = 'Nothing for you to do.', HELP = 'Please get help so we can look.';
  const health = bank.health || {}, sync = bank.reconciliation || {}, history = bank.history || {}, code = health.last_error_code || null;
  const simple = (bank.provider || provider) === 'simplefin', local = bank.refresh_owner === 'laptop', detail = bank.status_detail || '';
  // A new link that is in use, or an old one that is in use again, shows its own
  // health. What its review still holds is a note, never a warning for good.
  const linkState = bank.replacement_state || null, inUse = bank.status !== 'removed' && ['active', 'rolled_back'].includes(linkState);
  const check = currentCheck(inUse ? { ...bank, replacement_ref: null, replacement_state: null } : bank, now);
  const success = Date.parse(check.receipt || ''), full = Number.isFinite(success), age = now - success;
  const connected = now - Date.parse(bank.connected_at || ''), due = Date.parse(health.next_due_at || ''), pastDue = now - due;
  const time = full ? timeWords(check.receipt, now, timeZone) : null;
  const silent = (bank.silent_banks || []).filter(row => row && row.bank);
  const names = rows => rows.map(row => row.bank).join(' and ');
  const silentLine = names(silent) + ' did not answer the last check.' + (bank.all_silent ? '' : ' The other banks on this link did.');
  // These sentences are the Brain's own, so they are not quoted as the bank service's words.
  const own = /^(?:SimpleFIN reported an issue|SimpleFIN status could not be read|A bank needs a new sign-in|Sign in again at SimpleFIN for: )/;

  const href = mode => '/app/connect/bank?mode=' + mode + '&item_ref=' + encodeURIComponent(bank.item_ref) +
    (mode === 'replace' && bank.replacement_ref ? '&operation_ref=' + encodeURIComponent(bank.replacement_ref) : '');
  const help = { kind: 'help', label: 'Get help', href: '/app?view=help' }, again = { kind: 'check', label: 'Check again', href: null };
  // A step the owner cannot take during an update keeps its sentence and loses its button.
  const step = button => !canChange || paused ? null : bank.action === null ? help : button;
  const link = label => step(simple ? help : { kind: 'link', label, href: href('replace') });
  const later = paused ? ' You can do this when the update is done.' : '';
  const retry = paused ? 'We try again when the update is done.' : local ? 'We try again when your computer is on.' : 'We try again by ourselves.';

  // Balances that differ. When another state wins they stay readable in the details.
  const off = health.tie_out_reason === 'tie_out_gap', balances = health.balance_off || {}, compared = balances.compared || 0, open = balances.waiting || 0;
  const count = compared + open, next = paused ? 'when the update is done' : 'at the next daily check';
  const balance = !off ? null : count === 0 ? 'A balance at this bank does not match your records yet. We compare it again ' + next + '.'
    : compared === 0 ? (count === 1 ? "One account's balance did not match last time, and we could not compare it again yet. We try again " + next + '.'
      : count + ' accounts had balances that did not match last time, and we could not compare them again yet. We try again ' + next + '.')
    : count === 1 ? "One account's balance does not match your records yet. We compare it again " + next + '.'
    : count + ' accounts have balances that do not match your records yet. We compare them again ' + next + '.';
  const owners = Number.isSafeInteger(bank.accounts_needing_owner) && bank.accounts_needing_owner > 0 ? bank.accounts_needing_owner : 0;
  const ownerLine = owners + (owners === 1 ? ' account needs' : ' accounts need') + ' an owner: a person or a business.';

  const saved = full ? 'Last full check ' + time + '. ' + SAFE : health.last_successful_sync_at ? SAFE : 'No full check yet. ' + SAFE;
  const fine = 'Connected. Last full check ' + time + '.';
  const say = (state, badge, tone, line1, line2, button = null) => {
    const details = [];
    if (state !== 'owner' && owners) details.push(ownerLine);
    if (off && state !== 'balance') details.push(balance);
    for (const row of balances.accounts || []) details.push(row.label + ": the bank's balance and your saved records do not match. A record may be missing or counted twice. If this is still here in a week, get help." +
      (row.pending ? ' Pending payments may explain it.' : '') + (row.difference ? ' ' + (row.compared ? '' : 'The last comparison we have: ') + row.difference : ''));
    if (history.state === 'failed') details.push('Some older records may be missing.');
    if (!['fine', 'balance', 'older'].includes(state)) for (const issue of bank.provider_issues || []) if (typeof issue.text === 'string' && issue.text) details.push(own.test(issue.text) ? issue.text.slice(0, 200) : 'The bank service says: "' + issue.text.slice(0, 200) + '"');
    const cloud = health.cloud_sync || {};
    if (bank.status !== 'removed') {
      if (cloud.last_success_at) details.push('Checked in the cloud: ' + cloud.last_success_at.slice(0, 10) + ' ' + cloud.last_success_at.slice(11, 16) + ' UTC.');
      if (health.http_line) details.push(health.http_line);
      // A cloud code can outlive a later good read, so it only stands beside an open error.
      if (code) details.push('Code for support: ' + [...new Set([code, cloud.code].filter(Boolean))].join(', ') + '.');
      if (bank.refresh_owner) details.push(local ? 'Updates from your computer. Keep it on.' : 'Updates from your cloud.');
    }
    return { state, badge, tone, line1, line2, button, needs: tone === 'act', details,
      help: state === 'balance' ? help : null,
      note: inUse && bank.replacement_ref && !['removing', 'not_removed', 'link'].includes(state)
        ? { text: 'Some records may still need your review.', button: canChange && !paused && !simple ? { kind: 'review', label: 'Review', href: href('replace') } : null } : null };
  };

  const removal = bank.revocation || {};
  if (check.revoking) return removal.outcome_unknown === true || removal.outcome_state === 'unknown'
    ? say('not_removed', 'Not confirmed', 'act', 'Your saved records stay.', 'We could not confirm that access has ended. Please get help so we can check.', help)
    : say('removing', 'Removing', 'calm', 'Your saved records stay.', 'We asked for access to end and wait for the answer. ' + NOTHING);
  if (bank.status === 'removed') return linkState === 'active'
    ? say('replaced', 'Replaced', 'calm', 'Your saved records stay. The new link brings in new ones.', 'The old link may still have access at your bank. You can end it there.')
    : say('removed', 'Removed', 'calm', 'Your saved records stay.', 'No new records come in. ' + (simple ? 'Please also end access in SimpleFIN Bridge.' : NOTHING));
  if (linkState === 'history_review') return say('review', 'Review', 'act', saved, 'New records are here and wait for your review.' + later, link('Review'));
  if (bank.replacement_ref && !inUse) return say('link_started', 'Link again', 'act', saved, 'You started to link this bank again, but it is not finished. New records wait until it is.' + later, link('Continue'));
  // A new link that was undone leaves the old one without access, so trying again cannot help.
  const undone = linkState === 'rolled_back' && bank.status === 'error' && detail === 'Replacement rolled back. Saved access still needs recovery.';
  if (undone || health.needs_reconnect || bank.access_reference_state === 'unreadable' || code === 'BANK_ACCESS_REFERENCE_UNREADABLE')
    return say('link', 'Link again', 'act', saved, 'This bank must be linked once more. New records wait until you do.' + later, link('Link again'));
  if (health.needs_sign_in || ['reauth_required', 'permission_revoked'].includes(bank.status))
    return say('sign_in', 'Sign in again', 'act', saved, 'Your bank asks you to sign in again. New records wait until you do.' + later, step({ kind: 'sign_in', label: 'Sign in again', href: href('reauthorise') }));
  const signIn = silent.filter(row => row.sign_in);
  if (signIn.length) return say('sign_in_simplefin', 'Sign in again', 'act', saved,
    names(signIn) + (signIn.length === 1 ? ' asks' : ' ask') + ' you to sign in again at SimpleFIN. ' + (bank.all_silent || signIn.length < silent.length ? 'New records wait until you do.' : 'The other banks on this link answered.'), help);
  if (code === 'simplefin_payment_required') return say('payment', 'Check your plan', 'act', saved,
    'SimpleFIN says your plan needs payment. Sign in at SimpleFIN and check your plan. New records wait until then.', again);
  // SimpleFIN asked for a sign-in, but it did not say which bank, or we do not know its name.
  if (simple && bank.sign_in_asked && code === 'BANK_SYNC_PARTIAL') return say('sign_in_simplefin', 'Sign in again', 'act', saved,
    'A bank on this link asks you to sign in again at SimpleFIN. Its new records wait until you do.', help);
  // The provider's own reason is saved in the detail. Some of these need the owner, some need us. None mends by trying again.
  const reason = code || bank.status === 'error' ? (/^Bank activity could not be updated \(([A-Z_]+)\)\.$/.exec(detail) || [])[1] : null;
  if (['ITEM_LOCKED', 'PASSWORD_RESET_REQUIRED', 'USER_SETUP_REQUIRED', 'INSUFFICIENT_CREDENTIALS', 'INVALID_CREDENTIALS', 'INVALID_MFA', 'INVALID_OTP', 'INVALID_UPDATED_USERNAME',
    'OAUTH_CONSENT_EXPIRED', 'OAUTH_INVALID_TOKEN', 'OAUTH_USER_REVOKED', 'USER_ACCOUNT_REVOKED', 'PENDING_DISCONNECT'].includes(reason))
    return say('bank_asks', 'Check your bank', 'act', saved, "Your bank needs something from you. Sign in on your bank's own website and see what it asks. If this stays, get help.", help);
  if (['INSTITUTION_NO_LONGER_SUPPORTED', 'INSTITUTION_REGISTRATION_REQUIRED', 'ITEM_NOT_SUPPORTED', 'MFA_NOT_SUPPORTED', 'NO_ACCOUNTS', 'PRODUCTS_NOT_SUPPORTED', 'PRODUCT_NOT_ENABLED',
    'UNAUTHORIZED_INSTITUTION', 'CREDITS_EXHAUSTED'].includes(reason) || (code && /^SimpleFIN returned a currency that this Brain does not support\./.test(detail)))
    return say('stopped', 'Not updated', 'act', saved, 'We cannot read this bank now, and trying again will not mend it. ' + HELP, help);
  // Trying again does not mend a key, so this one never says "by ourselves".
  if (code && /INVALID_API_KEYS/.test(detail)) return say('keys', 'Not updated', 'act', saved, "The keys for your bank's service do not work, so newer records are not in yet. " + HELP, help);
  // An old check must stay readable here too, so it takes the place of "Connected."
  if (owners) return say('owner', 'Choose owner', 'act', age > TWO_DAYS || health.overdue ? saved : (code || bank.status !== 'connected' ? '' : 'Connected. ') + SAFE,
    ownerLine + ' New records wait until you choose.' + later, step({ kind: 'owner', label: 'Choose owner', href: '/app/connect/bank#accounts' }));

  const known = ['connected', 'error'].includes(bank.status) && !(health.last_successful_sync_at && !full);
  const waitingForUs = ['pending', 'retryable'].includes(health.pending_state) && pastDue > 12 * HOUR;
  const lateCheck = Boolean(health.pending_overdue || waitingForUs);
  if (paused && known && (!full || health.overdue || lateCheck || pastDue >= 0 || sync.refresh_pending || age > TWO_DAYS || (!Number.isFinite(due) && age > 26 * HOUR)))
    return say('paused', 'Waiting', 'calm', saved, code === 'BANK_SYNC_PARTIAL' ? 'The last check brought in only some records. ' + retry
      // No check runs during an update, so this failure is older than it.
      : code || bank.status === 'error' ? 'The last check did not finish. ' + retry : 'New records wait until the update is done.');
  const unknown = () => say('unknown', 'Not confirmed', 'act', SAFE, 'We could not tell if this bank is up to date. Check again, or get help if this stays.', again);
  if (!known) return unknown();
  const computer = () => say('late_computer', 'Check is late', 'act', saved, 'This bank updates from your computer. Please turn it on and stay signed in. If this stays, get help.', help);

  if (!full) {
    // A link from before these checks were saved has an age, but that proves nothing about its first load.
    if (!(connected >= 0) || (connected > TWO_DAYS && !health.overdue && bank.last_synced_at && !health.last_attempt_at)) return unknown();
    if (connected > TWO_DAYS || health.overdue) return local ? computer() : say('slow', 'Not finished', 'act', 'Connected. What has come in is saved.',
      'The first load is taking too long. Answers may miss some of this bank. ' + HELP, help);
    if (bank.status === 'connected' && !lateCheck && (!code || code === 'BANK_SYNC_PARTIAL') && !(sync.state === 'retryable' && code !== 'BANK_SYNC_PARTIAL') && !['refused', 'unavailable'].includes(sync.state))
      return say('loading', 'Loading', 'calm', 'Connected. Your first records are on their way.',
        'Until this is done, answers may miss some of this bank. ' + (local ? 'Please keep your computer on.' : NOTHING + ' You can close this page.'));
  }
  if (full && age > TWO_DAYS) return local ? computer() : say('not_updated', 'Not updated', 'act', saved,
    (silent.length ? silentLine + ' ' : 'Newer records are not in yet. ') + HELP, help);
  const late = () => say('late', 'Check is late', 'calm', saved, 'Our next check is late, so newer records may be missing. Nothing for you to do yet.');
  if (lateCheck || health.overdue) return local ? computer() : late();

  const trying = (state, why) => say(state, 'Trying again', 'calm', saved, why + ' ' + retry + ' ' + (local && !paused ? 'Please keep it on.' : NOTHING));
  if ((code && code !== 'BANK_SYNC_PARTIAL') || (!code && (bank.status === 'error' || sync.state === 'retryable'))) {
    if (['RATE_LIMIT_EXCEEDED', 'simplefin_daily_request_limit', 'simplefin_rate_limited'].includes(code)) return trying('limited', "Your bank's service asked us to wait a little.");
    // Only the provider itself can say that it was down. Every other failure is just not finished.
    const down = Boolean(health.try_again) || ['The institution is down.', 'The institution is not responding.'].includes(detail) || /\(INSTITUTION_(?:DOWN|NOT_RESPONDING)\)/.test(detail);
    return down ? trying('down', "Your bank's service did not answer.") : trying('failed', 'The last check did not finish.');
  }
  if (code === 'BANK_SYNC_PARTIAL' || (simple && history.partial)) return silent.length && !bank.all_silent
    ? say('one_silent', 'Connected', 'calm', saved, silentLine + ' ' + retry + ' ' + NOTHING)
    : trying('partial', silent.length ? silentLine : 'The last check brought in only some records.');
  if (check.problem || !full) return unknown();
  // After half a day it is no longer "on its way", whatever state the check was saved in.
  if (!local && pastDue > 12 * HOUR && age > 26 * HOUR) return late();
  if (sync.refresh_pending || (!local && pastDue >= 0 && age > 26 * HOUR)) return say('catching_up', 'Catching up', 'calm', saved,
    local ? 'Newer records come in when your computer is on.' : 'Newer records are on their way. ' + NOTHING);
  // "Still loading" needs a load that was started.
  if (history.partial && history.state === 'none' && history.backfill_complete !== false) return unknown();
  if (history.partial || history.backfill_complete === false) return history.state === 'failed'
    ? say('older_failed', 'Not finished', 'act', fine, 'Some older records did not come in. ' + HELP, help)
    : say('older', 'Connected', 'calm', fine, (paused ? 'Older records wait until the update is done. ' : 'Older records are still loading. ') + NOTHING);
  if (balance) return say('balance', 'Connected', 'calm', fine, balance + ' Nothing for you to do now.');
  return check.current && !attention ? say('fine', 'Up to date', 'good', fine, NOTHING) : unknown();
}

/** The words of one bank, for every surface that can import this module. */
export const bankWords = (bank, options = {}) => bankOwnerWords(bank, { now: Date.now(), ...options }, bankCurrentCheck, bankTime);

const GONE = ['removed', 'replaced'];
export const BANK_UPDATE_OPEN = 'An update of your Brain is not finished yet. New bank records wait until it is. Your saved records are safe. ' +
  'If no update is running on your computer, say “Update my Brain” in Claude there.';
export const BANK_CLOUD_LINE = 'Your banks update by themselves, even when your computer is off.';

/** Owner steps first, then what is not finished, then the banks that are fine. */
export const bankOrder = words => words.needs ? 0 : words.state === 'fine' ? 2 : GONE.includes(words.state) ? 3 : 1;

/** What is said once for the whole list, not in every row. */
export function bankListWords(all, { paused = false } = {}) {
  const rows = all.filter(words => !GONE.includes(words.state));
  if (paused || !rows.length) return null;
  const needs = rows.filter(words => words.needs).length, fine = rows.filter(words => words.state === 'fine').length;
  if (needs) return needs === 1 ? (rows.length === 1 ? null : '1 bank needs you. It is at the top.') : needs + ' banks need you. They are at the top.';
  if (rows.length === 1) return null;
  return fine === rows.length ? 'All ' + fine + ' banks are up to date. Nothing for you to do.'
    : fine === 0 ? 'Your saved records are safe. Nothing for you to do now.'
    : fine + ' of ' + rows.length + ' banks ' + (fine === 1 ? 'is' : 'are') + ' up to date. Nothing for you to do now.';
}

/** Does a row already say why the shared "Bank activity" source needs a look? These states leave a good read alone,
 * so they never explain it: another trouble of that source must stay in sight. */
const READ_WELL = ['fine', 'balance', 'older', 'owner', 'review', 'removing', 'not_removed', ...GONE];
export const banksExplained = all => all.some(words => !READ_WELL.includes(words.state));

/** The banks that are not fine but ask nothing of the owner, for Home. */
export function banksStillChecked(all) {
  const open = all.filter(words => !words.needs && words.state !== 'fine' && !GONE.includes(words.state)).length;
  return !open ? null : (open === 1 ? 'One bank is' : open + ' banks are') + ' still being checked.';
}
