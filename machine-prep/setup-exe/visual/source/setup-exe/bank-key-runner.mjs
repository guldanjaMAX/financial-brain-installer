// Secret input crosses only bounded stdin. argv contains trusted paths and the
// checked Finish hostname. No shell, clipboard reader, browser or secret file.
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync, lstatSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createBankDaily, dailyAttention, repairSetupDaily} from './bank-daily.mjs';
export function validPair(value) {
  const token = text => typeof text === 'string' && text.trim().length > 0 &&
    text.trim().length <= 256 && /^[\x21-\x7e]+$/.test(text.trim());
  return value && Object.keys(value).sort().join(',') === 'clientId,environment,registered,secret' &&
    token(value.clientId) && token(value.secret) && value.clientId.trim() !== value.secret.trim() &&
    ['sandbox','production'].includes(value.environment) && value.registered === true;
}
export async function readInput(input) {
  let chunks = [], size = 0, buffer;
  try {
    for await (const chunk of input) {
      const bytes = Buffer.from(chunk); if (Buffer.isBuffer(chunk)) chunk.fill(0);
      chunks.push(bytes); size += bytes.length;
      if (size > 2048) throw Error('BANK_INPUT_INVALID');
    }
    buffer = Buffer.concat(chunks);
    let value;
    try { value = JSON.parse(buffer.toString('utf8')); } catch { throw Error('BANK_INPUT_INVALID'); }
    if (!validPair(value)) throw Error('BANK_INPUT_INVALID');
    return value;
  } finally { buffer?.fill(0); chunks.forEach(chunk => chunk.fill(0)); chunks = null; }
}
const result = outcome => ({outcome});
export async function saveBankKeys(product, manifest, expectedHost, input, progress = () => {}, options = {}) {
  try {
    const daily=await createBankDaily(product,manifest,options);
    return await daily.withLock(async()=>{
      let manifestRebound = false;
      const bank=await saveBankKeysLocked(product,manifest,expectedHost,input,progress,daily,
        write => { manifestRebound = write?.daily?.verified === true; });
      return {...bank,daily:await daily.finish({manifestRebound})};
    });
  } catch {return {...result('unavailable'),daily:dailyAttention()};}
  finally {if(input)input.clientId=input.secret=null;}
}
async function saveBankKeysLocked(product, manifest, expectedHost, input, progress, daily, recordWrite) {
  let originalBytes, stagedBytes, changed = false, phase = 'prepare';
  try {
    if (!validPair(input)) return result('invalid');
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return result('unavailable');
    originalBytes = readFileSync(manifest);
    const original = JSON.parse(originalBytes.toString('utf8'));
    const domain = String(original.brain?.domain || '');
    const address = new URL(domain.includes('://') ? domain : 'https://' + domain);
    if (address.protocol !== 'https:' || address.host !== expectedHost || address.username || address.password || address.port ||
        address.pathname !== '/' || address.search || address.hash) return result('unavailable');
    const prior = original.corpora?.bank_feed || {};
    if (prior.provider && prior.provider !== 'plaid' || ['api_base','link_sdk_url','link_global'].some(name => Object.hasOwn(prior,name))) return result('provider-conflict');
    // Recheck under the lock. A disabled template has no prior registration to transfer.
    if ((prior.enabled === true || prior.registered_redirect_uris?.length || prior.registered_webhook_uris?.length) &&
        (prior.environment ?? 'sandbox') !== input.environment) return result('environment-conflict');
    if (prior.registered_redirect_uris !== undefined && !Array.isArray(prior.registered_redirect_uris)) return result('unavailable');
    const redirect = new URL('/app/connect/bank',address).href;
    const next = structuredClone(original);
    next.corpora ??= {};
    next.corpora.bank_feed = {...prior,enabled:true,provider:'plaid',environment:input.environment,
      registered_redirect_uris:[...new Set([...(prior.registered_redirect_uris || []),redirect])]};
    changed = JSON.stringify(next) !== JSON.stringify(original);
    await daily.capture(original,next);
    // Use exactly the manifest-bound control session and product deploy/custody
    // functions. No ambient token lookup, CLI dispatch or interactive fallback.
    return await product.withManifestCloudflareControl(manifest, async () => {
      if (changed) {
        phase = 'manifest'; progress('configuring');daily.assertOwned();
        recordWrite(await product.writeManifestAtomically(manifest,next,{
          backupLabel:'setup-bank',expectedOriginalBytes:originalBytes,setupBank:'save',
        }));
        stagedBytes = readFileSync(manifest);
        if (JSON.stringify(JSON.parse(stagedBytes.toString('utf8'))) !== JSON.stringify(next)) return result('unavailable');
      }
      // Always redeploy, even on retry: a previous upload may have stopped at
      // any point. Deploy alone creates/verifies the independent wrapping key.
      phase = 'deploy'; progress('deploying');daily.assertOwned();
      try { await product.cmdDeploy(manifest,{nextSteps:false}); }
      catch {
        if (changed) {
          try {
            daily.assertOwned();
            recordWrite(await product.writeManifestAtomically(manifest,original,{
              backupLabel:'setup-bank-rollback',expectedOriginalBytes:stagedBytes,setupBank:'rollback',
            }));
          } catch { return result('deploy-uncertain'); }
        }
        return result('deploy-failed');
      }
      phase = 'save'; progress('saving');daily.assertOwned();
      let values = [input.clientId.trim(),input.secret.trim()];
      input.clientId = input.secret = null;
      try {
        // The existing hidden-input seam feeds the SAME validation, name
        // inventory, wrapping-key prerequisite, PUTs and readback as the CLI.
        const saved = await product.cmdConnectBank(manifest,{'replace-keys':true},{
          open:false,readSecret:async () => {
            if (!values.length) throw Error('BANK_INPUT_EXHAUSTED');
            return values.shift();
          },
        });
        if (saved?.provider !== 'plaid' || saved?.secrets_written?.length !== 2 ||
            !['BANK_FEED_CLIENT_ID','BANK_FEED_SECRET'].every(name => saved.secrets_written.includes(name))) return result('save-failed');
        return result('saved');
      } catch (error) {
        return result(error?.code === 'INVALID_API_KEYS' ||
          /^Plaid rejected this client_id and secret for the (sandbox|production) environment\./.test(String(error?.message || '')) ? 'invalid-keys' : 'save-failed');
      } finally { values.fill(null); values = null; }
    },{interactive:false,command:'connect'});
  } catch { return result(phase === 'save' ? 'save-failed' : 'unavailable'); }
  finally {
    if (input) input.clientId = input.secret = null;
    originalBytes?.fill(0); stagedBytes?.fill(0);
  }
}
// Read-only Finish mode shares this installed-runtime/stdio channel with bank
// setup. It never enters bank save, Cloudflare control, deployment or login.
async function readFinishSchedule(product, manifest, value, options) {
  const scheduler = options.scheduler ?? await import(new URL('./operations/daily-refresh-scheduler.mjs', options.runtimeURL));
  const plan = await product.buildConfiguredDailyPlan(value, manifest);
  const schedule = scheduler.statusDailyRefreshSchedule(plan, options.schedulerOptions || {});
  const scheduled = plan.enabled === true && plan.ready === true &&
    schedule.installed === true && schedule.enabled === true && schedule.verified === true &&
    schedule.definition_matches_plan === true && schedule.plan_matches_registered_definition === true &&
    schedule.registered_node_usable === true && schedule.registered_runner_usable === true;
  return {
    watch: scheduled && plan.sources.some(source => source.key === 'local_folder' && source.enabled === true &&
      source.class === 'machine-pull' && source.owner === 'daily-task' && source.status === 'ready'),
    dailyCompleted: scheduled && schedule.last_result === 'complete',
  };
}
export async function readFinishWatch(product, manifest, value, options = {}) {
  return (await readFinishSchedule(product, manifest, value, options)).watch;
}
export async function readFinishStatus(product, manifest, expectedHost, options = {}) {
  const status = {passkey:null,files:null,watch:null,bank:null,dailyCompleted:null};
  try {
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return status;
    const value = JSON.parse(readFileSync(manifest,'utf8'));
    const domain = value.brain?.domain;
    if (typeof domain !== 'string' || domain !== domain.trim()) return status;
    const address = new URL(domain.includes('://') ? domain : 'https://' + domain);
    if (address.protocol !== 'https:' || address.host !== expectedHost || address.username || address.password ||
        address.port || address.pathname !== '/' || address.search || address.hash) return status;
    const localSchedule = async () => {
      try {
        const observed = await readFinishSchedule(product, manifest, value, options);
        status.watch = observed.watch;
        status.dailyCompleted = observed.dailyCompleted;
      } catch { /* An unavailable local task is not completion evidence. */ }
    };
    const remote = async () => {
      let key;
      try { key = product.resolveAdminKey(manifest,{ignoreEnvironment:true}); } catch { return; }
      if (!key) return;
      const read = async (field, path, confirm) => {
        try {
          const response = await (options.request || fetch)(new URL(path,address).href,{
            method:'GET',redirect:'error',headers:{'X-Admin-Key':key},signal:AbortSignal.timeout(12000)});
          if (response.ok) status[field] = confirm(await response.json());
        } catch { /* Only fixed nullable booleans cross back to Setup. */ }
      };
      const sources = [value.corpora?.local_folder?.enabled === true ? value.corpora.local_folder.source || 'documents' : null,
        value.corpora?.google_drive?.enabled === true ? 'drive' : null].filter(Boolean);
      await Promise.all([
        read('passkey','/api/admin/auth/devices', body => Array.isArray(body?.devices) ? body.devices.some(device =>
          typeof device?.credential_id === 'string' && device.credential_id.length > 0 &&
          device.grant_id == null && device.document_grant_id == null) : null),
        read('files','/api/admin/brain/documents', body => Array.isArray(body?.rows) ? body.rows.some(row =>
          sources.includes(row?.source_type) && row.has_documents === true) : null),
        read('bank','/api/bank-feed/status', body => Array.isArray(body?.connections) ?
          body.connections.some(item => item?.status === 'connected') : null),
      ]);
    };
    await Promise.all([localSchedule(),remote()]);
  } catch { /* Missing or changed installation: remain pending without raw errors. */ }
  return status;
}
// Use the installed desktop connector and its account checks. The Microsoft
// application ID is public. Only the outcome and scheduler receipt reach Setup.
export async function connectMicrosoft(product, manifest, expectedHost, clientId, options = {}) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(clientId) ||
      typeof product.cmdConnectProvider !== 'function') throw Error('MICROSOFT_UNAVAILABLE');
  const daily = options.daily ?? await createBankDaily(product,manifest,options);
  let approved;
  const saved = await daily.withLock(async () => {
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('MICROSOFT_TARGET');
    const before = readFileSync(manifest), prior = JSON.parse(before);
    const domain = String(prior.brain?.domain || '');
    const url = new URL(domain.includes('://') ? domain : 'https://'+domain);
    if (url.href !== 'https://'+expectedHost+'/' || prior.operations?.cloud_microsoft_enabled)
      throw Error('MICROSOFT_TARGET');
    const next = structuredClone(prior);
    next.corpora ??= {};
    next.corpora.microsoft = {...next.corpora.microsoft,enabled:true};
    const changed = !prior.corpora?.microsoft?.enabled;
    await daily.capture(prior,next);
    const write = (value,bytes,mode) => {
      daily.assertOwned();
      return product.writeManifestAtomically(manifest,value,{expectedOriginalBytes:bytes,backupTag:'setup-email-'+randomUUID(),setupMicrosoft:mode});
    };
    const written = changed && await write(next,before,'connect');
    const staged = readFileSync(manifest);
    if (!isDeepStrictEqual(JSON.parse(staged),next)) throw Error('MICROSOFT_CHANGED');
    try {
      daily.assertOwned();
      const receipt = await product.cmdConnectProvider('microsoft',manifest,{},
        {credentials:{clientId},quiet:true,environment:{}});
      daily.assertOwned();
      if (!staged.equals(readFileSync(manifest)) || !receipt?.connected || receipt.connected!==true ||
          receipt.provider!=='microsoft') throw Error('MICROSOFT_PENDING');
    } catch (error) {
      if (changed && staged.equals(readFileSync(manifest))) await write(prior,staged,'rollback');
      throw error;
    }
    // Never switch on a paused task here. The owner can repair it explicitly.
    const status = await daily.finish({manifestRebound:written?.daily?.verified === true});
    if (microsoftSelected(next) && staged.equals(readFileSync(manifest))) approved = fingerprint(staged);
    return {outcome:'saved',daily:status};
  });
  // A starter failure cannot undo a saved sign-in or certify a load. Only
  // the registered source receipt can do that. Polls never start a worker.
  if (approved) {
    try { await (options.startLoad ?? startMicrosoftLoad)(options.runtimeURL, manifest, approved); }
    catch { /* Leave the source pending for daily refresh. */ }
  }
  return saved;
}

const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');
const microsoftSelected = m => m.corpora?.microsoft?.enabled === true && !m.operations?.cloud_microsoft_enabled &&
  m.operations?.daily_refresh?.sources?.microsoft?.state !== 'held';
async function startMicrosoftLoad(runtimeURL, manifest, approved) {
  const {setupGoogleLoadEnvironment} = await import(new URL('./operations/installer-google-sources.mjs',runtimeURL));
  const child = spawn(process.execPath,[fileURLToPath(import.meta.url),fileURLToPath(runtimeURL),manifest,approved,'--load-microsoft'],
    {detached:true,windowsHide:true,stdio:'ignore',env:setupGoogleLoadEnvironment()});
  await new Promise((resolve,reject)=>{child.once('error',reject);child.once('spawn',resolve);});
  child.unref();
}

export async function loadMicrosoft(product, manifest, approved, lifecycle) {
  return lifecycle.withBrainLifecycleLock({manifestPath:manifest,operation:'load'}, async lease=>{
    lease.assertOwned();
    const bytes=readFileSync(manifest);
    if (fingerprint(bytes)!==approved || !microsoftSelected(JSON.parse(bytes))) return;
    // Microsoft cursors do not allow a sample limit.
    return product.runCliCommandWithCredentialBoundary('load',()=>product.cmdLoad(manifest,{
      flags:{only:'microsoft'}, lifecycleLockHeld:true, assertOwned:()=>lease.assertOwned()
    }),{manifestPath:manifest});
  });
}


async function main() {
  // Silence before product import. Only fixed progress/result codes cross back
  // to the host; arbitrary product/provider output cannot reach logs or help.
  const output = process.stdout.write.bind(process.stdout);
  console.log = console.info = console.warn = console.error = () => {};
  process.stdout.write = process.stderr.write = () => true;
  let input, phase = 'input';
  try {
    if (process.argv[5] === '--load-microsoft') {
      const runtimeURL=pathToFileURL(process.argv[2]);
      await loadMicrosoft(await import(runtimeURL.href),process.argv[3],process.argv[4],
        await import(new URL('./operations/brain-lifecycle-lock.mjs',runtimeURL)));
      return;
    }
    if (process.argv[5] === '--microsoft') {
      let text = '';
      for await (const chunk of process.stdin) {
        text += chunk;
        if (text.length>36) throw Error('MICROSOFT_INPUT');
      }
      const runtimeURL=pathToFileURL(process.argv[2]);
      const receipt=await connectMicrosoft(await import(runtimeURL.href),process.argv[3],process.argv[4],text,{runtimeURL});
      output(JSON.stringify(receipt)+'\n'); return;
    }
    if (!['--repair-daily','--finish-status'].includes(process.argv[5])) input = await readInput(process.stdin);
    phase = 'runtime';
    const runtimeURL=pathToFileURL(process.argv[2]);
    const product = await import(runtimeURL.href);
    if (process.argv[5] === '--finish-status') {
      output(JSON.stringify(await readFinishStatus(product,process.argv[3],process.argv[4],{runtimeURL}))+'\n');return;
    }
    if (process.argv[5] === '--repair-daily') {
      // Empty stdin keeps the ordinary repair path. The optional native pick
      // is private to this operation and never comes from the web page.
      let encoded='';
      for await (const chunk of process.stdin) {
        encoded+=chunk;
        if (encoded.length>65536) throw Error('DAILY_INPUT');
      }
      const selection=encoded ? JSON.parse(Buffer.from(encoded,'base64').toString('utf8')) : undefined;
      if (encoded && !selection) throw Error('DAILY_INPUT');
      output(JSON.stringify({outcome:'saved',daily:await repairSetupDaily(product,process.argv[3],{runtimeURL,expectedHost:process.argv[4],selection})})+'\n');return;
    }
    const receipt = await saveBankKeys(product,process.argv[3],process.argv[4],input,
      stage => output(JSON.stringify({stage}) + '\n'),{runtimeURL});
    output(JSON.stringify(receipt) + '\n');
  } catch { if(process.argv[5] === '--finish-status') {output(JSON.stringify({passkey:null,files:null,watch:null,bank:null,dailyCompleted:null})+'\n');return;} output(JSON.stringify({...result(phase === 'input' ? 'invalid' : 'unavailable'),daily:dailyAttention()}) + '\n'); }
  finally { if (input) input.clientId = input.secret = null; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
