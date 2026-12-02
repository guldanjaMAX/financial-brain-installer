// The only secret input is bounded stdin. argv carries product/manifest paths only.
import { pathToFileURL } from 'node:url';
export const validKey = value => typeof value === 'string' && value.length >= 20 && value.length <= 2048 &&
  /^sk-ant-[\x21-\x7e]+$/.test(value) && !/^sk-ant-(?:admin|oat)/.test(value);
export async function readKey(input) {
  let chunks = [], size = 0, text = null;
  try {
    for await (const chunk of input) {
      const bytes = Buffer.from(chunk);
      if (Buffer.isBuffer(chunk)) chunk.fill(0);
      chunks.push(bytes); size += bytes.length;
      if (size > 2048) throw Error('KEY_INPUT_INVALID');
    }
    const bytes = Buffer.concat(chunks);
    try { text = bytes.toString('utf8'); } finally { bytes.fill(0); }
    if (!validKey(text)) throw Error('KEY_INPUT_INVALID');
    return text;
  } finally { chunks.forEach(bytes => bytes.fill(0)); chunks = null; text = null; }
}
const failed = (code, keyStored = false) => ({status:'pending', verified:false, reason:({
  anthropic_key_not_accepted:'invalid', anthropic_account_needs_credit:'unavailable', anthropic_check_failed:'offline',
})[code] || 'unverified', ...(keyStored ? {keyStored:true} : {})});
export async function saveKey(product, manifest, keyText) {
  const holder = {anthropicKeyText:keyText}; keyText = null;
  try {
    if (!validKey(holder.anthropicKeyText)) return failed();
    // Resolve only this manifest's bound account/profile. No ambient global
    // Wrangler lookup or browser reauthorization belongs in this child.
    const result = await product.withManifestCloudflareControl(manifest, () =>
      product.cmdConnectAnthropic(manifest, {json:true}, holder), {interactive:false});
    if (result?.status === 'nothing_changed' || result?.rolled_back !== false ||
        result?.answer_model !== 'claude-opus-5-5' || result?.gate_model !== 'claude-sonnet-5-5' ||
        result?.worker_check?.answer?.model !== result?.answer_model || result?.worker_check?.check?.model !== result?.gate_model ||
        !['ok','daily_limit'].includes(result?.worker_check?.answer?.status) ||
        !['ok','daily_limit'].includes(result?.worker_check?.check?.status) ||
        !['written','verified'].includes(result?.guide_refresh?.outcome)) return failed(undefined,result?.key_written === true && result?.rolled_back === false);
    return {status:'configured', verified:true, connectionRefreshRequired:true};
  } catch (error) {
    return failed(error?.payload?.error_code);
  } finally { delete holder.anthropicKeyText; }
}
async function main() {
  // Silence before importing the product. Do not forward arbitrary logs/errors.
  const output = process.stdout.write.bind(process.stdout);
  console.log = console.info = console.warn = console.error = () => {};
  process.stdout.write = process.stderr.write = () => true;
  let keyText = null;
  let result = failed();
  try {
    keyText = await readKey(process.stdin);
    const product = await import(pathToFileURL(process.argv[2]).href);
    const pending = saveKey(product, process.argv[3], keyText);
    keyText = null;
    result = await pending;
  } catch { /* Only the fixed receipt crosses stdout. */ }
  finally { keyText = null; }
  output(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
