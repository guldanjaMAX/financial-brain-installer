import { fetchBrainWithAdminKey } from '../components/brain-http.mjs';
import { renderCliCommands } from './cli-guidance.mjs';
import { quotedPath } from './command-display.mjs';

const USAGE = 'brain ledger rekey <manifest> --account <account> --preview | --apply --approve <hash>';

/** The owner's own manifest in a line to copy: PowerShell refuses the sign < of "<manifest>". */
export const ownManifest = args => args.manifestPath ? quotedPath(args.manifestPath) : '<manifest>';

/** Parsed arguments and injected IO keep maintenance outside control-plane login. */
export function parseLedgerRekeyArgs(argv) {
  const [action, manifestPath, ...rest] = argv;
  const flags = {};
  if (action !== 'rekey' || !manifestPath || manifestPath.startsWith('-')) throw new Error(USAGE);
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (!['--account', '--preview', '--apply', '--approve'].includes(flag) || flag in flags) throw new Error(USAGE);
    flags[flag] = ['--account', '--approve'].includes(flag) ? rest[++i] : true;
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(flags['--account'] || '') ||
      (flags['--preview'] === true) === (flags['--apply'] === true) ||
      (flags['--apply'] ? !/^[a-f0-9]{64}$/.test(flags['--approve'] || '') : flags['--approve'] !== undefined)) throw new Error(USAGE);
  return { manifestPath, accountSlug: flags['--account'], dryRun: !!flags['--preview'], approve: flags['--approve'] };
}

export async function requestMaintenance(body, { manifest, credential, fetchImpl = fetch }) {
  const saved = manifest?.brain?.domain;
  if (typeof saved !== 'string' || !saved) throw new Error('A saved HTTPS Brain address is required for ledger recovery.');
  const base = new URL(saved.includes('://') ? saved : `https://${saved}`);
  if (base.protocol !== 'https:' || base.username || base.password || base.port || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('A saved HTTPS Brain address is required for ledger recovery.');
  }
  const response = await fetchBrainWithAdminKey(fetchImpl, new URL('/api/admin/fin/import-bank-export', base), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }, credential);
  const receipt = await response.json();
  if (!response.ok) throw new Error(receipt?.reason || 'Ledger recovery could not be verified. Preview again before applying.');
  return receipt;
}

export async function runLedgerRekey(args, deps) {
  const { write = console.log } = deps;
  const receipt = await requestMaintenance({ action: 'rekey', account_slug: args.accountSlug, dry_run: args.dryRun, approve: args.approve }, deps);
  if (typeof receipt?.complete !== 'boolean' || typeof receipt.blocked !== 'boolean' ||
      !Number.isSafeInteger(receipt.candidate_count) || receipt.candidate_count < 0 || receipt.candidate_count > 2000 ||
      !Number.isSafeInteger(receipt.mutation_count) || receipt.mutation_count < 0 ||
      receipt.mutation_count > receipt.candidate_count || receipt.dry_run !== args.dryRun ||
      !/^[a-f0-9]{64}$/.test(receipt.plan_hash || '')) throw new Error('Invalid ledger recovery receipt. No completion is claimed.');
  write(JSON.stringify(receipt));
  if (receipt.blocked) write('Ambiguous identities require a separately reviewed owner plan. Imports remain blocked; no rows changed.');
  else if (args.dryRun && receipt.candidate_count) write(renderCliCommands(`Review this page, then run brain ledger rekey ${ownManifest(args)} --account ${args.accountSlug} --apply --approve ${receipt.plan_hash}`));
  else if (!receipt.complete) write(renderCliCommands(`This page was verified. Imports remain blocked. For the next page run brain ledger rekey ${ownManifest(args)} --account ${args.accountSlug} --preview`));
  else write('Identity recovery is complete. The bank export can be retried.');
  return receipt;
}

const REMOVE_USAGE = 'brain ledger remove-import <manifest> --account <account> --preview | --apply --approve <hash>';
export function parseLedgerRemoveArgs(argv) {
  try { return parseLedgerRekeyArgs(['rekey', ...argv.slice(1)]); } catch { throw new Error(REMOVE_USAGE); }
}

export async function runLedgerRemove(args, deps) {
  const { write = console.log } = deps;
  const receipt = await requestMaintenance({ action: 'remove-import', account_slug: args.accountSlug, dry_run: args.dryRun, approve: args.approve }, deps);
  if (receipt?.account_slug !== args.accountSlug || receipt.dry_run !== args.dryRun || typeof receipt.blocked !== 'boolean' ||
      receipt.complete !== !args.dryRun || !/^[a-f0-9]{64}$/.test(receipt.plan_hash || '')) throw new Error('Invalid removal receipt. No completion is claimed.');
  write(JSON.stringify(receipt));
  // One account can hold several files, and all of them go.
  const several = receipt.files > 1, files = several ? `all ${receipt.files} bank files` : 'the 1 bank file';
  if (receipt.blocked) write('This account cannot be taken out. Only an imported file account that no closed or reconciled period uses can. Nothing changed.');
  else if (args.dryRun) write(renderCliCommands(`This takes all ${receipt.rows} imported payments of ${files} in this account out of every total. ${several ? 'If only one of them is wrong, import the others again afterwards. ' : ''}Live payments stay. Run brain ledger remove-import ${ownManifest(args)} --account ${args.accountSlug} --apply --approve ${receipt.plan_hash}`));
  else write(several ? `The imported payments of ${files} are out of every total. Import the right ones again now: until then their months are empty.`
    : 'The imported payments are out of every total. The file can be imported again.');
  return receipt;
}

const LINK_USAGE = 'brain ledger link-accounts <manifest> --manual <account> --live <account> [--unlink] --preview | --apply --approve <hash>';
export function parseLedgerLinkArgs(argv) {
  const [action, manifestPath, ...rest] = argv, flags = {};
  if (action !== 'link-accounts' || !manifestPath || manifestPath.startsWith('-')) throw new Error(LINK_USAGE);
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (!['--manual', '--live', '--unlink', '--preview', '--apply', '--approve'].includes(flag) || flag in flags) throw new Error(LINK_USAGE);
    flags[flag] = ['--manual', '--live', '--approve'].includes(flag) ? rest[++i] : true;
  }
  if (![flags['--manual'], flags['--live']].every(s => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s)) ||
      flags['--manual'] === flags['--live'] || (flags['--preview'] === true) === (flags['--apply'] === true) ||
      (flags['--apply'] ? !/^[a-f0-9]{64}$/.test(flags['--approve'] || '') : flags['--approve'] !== undefined)) throw new Error(LINK_USAGE);
  return { manifestPath, manualSlug: flags['--manual'], liveSlug: flags['--live'], unlink: !!flags['--unlink'],
    dryRun: !!flags['--preview'], approve: flags['--approve'] };
}

export async function runLedgerLink(args, deps) {
  const { write = console.log } = deps;
  const receipt = await requestMaintenance({ action: 'link-accounts', manual_account_slug: args.manualSlug,
    live_account_slug: args.liveSlug, unlink: args.unlink, dry_run: args.dryRun, approve: args.approve }, deps);
  if (typeof receipt?.complete !== 'boolean' || typeof receipt.blocked !== 'boolean' ||
      receipt.manual_account_slug !== args.manualSlug || receipt.live_account_slug !== args.liveSlug ||
      receipt.action !== (args.unlink ? 'unlink' : 'link') || receipt.dry_run !== args.dryRun ||
      ![0, 1].includes(receipt.mutation_count) || (args.dryRun && receipt.mutation_count !== 0) ||
      (!args.dryRun && (!receipt.complete || receipt.blocked)) || !/^[a-f0-9]{64}$/.test(receipt.plan_hash || '')) {
    throw new Error('Invalid account link receipt. No completion is claimed.');
  }
  write(JSON.stringify(receipt));
  const same = receipt.amounts_in_both;
  if (args.dryRun && !args.unlink && !receipt.blocked && !receipt.complete) {
    const said = slug => { const a = receipt.accounts?.find(row => row.account_slug === slug) ?? {}; return `"${a.label || slug}"${a.institution ? ` at ${a.institution}` : ''}`; };
    if (same?.in_file) write(`From ${same.from} to ${same.through}, ${same.in_both} of the ${same.in_file} different amounts in the file are in the live account too.${same.in_file < 5 ? ' That is too few to tell: compare the last digits of both accounts at the bank.' : ''}`);
    else write(`The file and the live account share no days, so no payment could be compared. Ask the owner first: is ${said(args.manualSlug)} the same account as ${said(args.liveSlug)}? Compare the bank and the last four digits on the download itself. If they differ, do not link.`);
    if (receipt.balances_join === true) write("The last balance in the file leads to the live account's balance, to the cent.");
    if (receipt.balances_join === false) write("The last balance in the file does not lead to the live account's balance. This is another account, or payments are missing between them. Find out which before linking.");
  }
  if (receipt.blocked) write(`${receipt.blocked_reason || 'This link needs review of account ownership or an outdated approval.'} No money or account rows changed.`);
  else if (receipt.feed_still_brings) write(renderCliCommands(`Wait with this link. ${receipt.feed_still_brings === 'history'
    ? 'The bank feed is still loading older payments of the live account.' : `The bank feed can still bring payments from ${receipt.feed_still_brings} on.`} Those that this file holds too would then count twice. Take the file out with brain ledger remove-import ${ownManifest(args)} --account ${args.manualSlug} --preview and import it again ${
    receipt.feed_still_brings === 'history' ? 'when the history is loaded, with only what the live account does not have then.' : 'without the payments from that day on.'}`));
  else if (args.dryRun) write(renderCliCommands(`Review both accounts and confirm they describe the same account before linking. Run brain ledger link-accounts ${ownManifest(args)} --manual ${args.manualSlug} --live ${args.liveSlug}${args.unlink ? ' --unlink' : ''} --apply --approve ${receipt.plan_hash}`));
  else write(args.unlink ? 'Account link removed and history retained.' : 'Account link verified. Covered live rows can now take precedence over the approved manual account.');
  return receipt;
}
