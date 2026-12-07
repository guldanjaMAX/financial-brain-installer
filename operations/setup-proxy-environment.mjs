/** Carry only Setup's prepared, credential-free proxy context through scrubbed children.
 * Ambient proxies still stay excluded unless Setup prepared the explicit context.
 * No values from a rejected context appear in errors or diagnostics.
 */
export function setupProxyEnvironment(environment = {}) {
  if (environment.BRAIN_SETUP_PROXY !== 'v1') return {};
  const invalid = () => { const error = new Error('The office proxy settings need IT review. Reopen Setup after IT checks the proxy.'); error.code = 'PROXY_CONFIGURATION'; throw error; };
  const address = value => {
    if (typeof value !== 'string' || !value || /[\s\x00-\x1f\x7f]/.test(value)) return invalid();
    let url;
    try { url = new URL(value); } catch { return invalid(); }
    if (url.protocol !== 'http:' || !url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return invalid();
    return url.origin;
  };
  const http = address(environment.HTTP_PROXY), https = address(environment.HTTPS_PROXY);
  const bypass = environment.NO_PROXY;
  if (typeof bypass !== 'string' || !bypass || bypass.length > 16384 || !/^[a-z0-9.,_:*\[\]-]+$/i.test(bypass)) return invalid();
  // Derive npm's settings from the same routes; never forward ambient npm tokens,
  // NODE_OPTIONS, TLS-disable flags, or unrelated settings as part of this context.
  return { BRAIN_SETUP_PROXY: 'v1', HTTP_PROXY: http, HTTPS_PROXY: https, NO_PROXY: bypass,
    NODE_USE_ENV_PROXY: '1', npm_config_proxy: http, npm_config_https_proxy: https, npm_config_noproxy: bypass };
}
