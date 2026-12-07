import assert from 'node:assert/strict';
const text = 'The approved project delivery milestone is December 18. The reviewed plan records the next steps.';
const json = (v, status = 200) => Response.json(v, { status });
// Cursor and revision IDs belong to their namespace. A permissive fake that
// ignores the path-root header would conceal the live team-space defect.
export function dropboxFixture({ team = true, path = '/selected', namespace = team ? '200' : '100', ambiguous = false } = {}) {
  const calls = [], cursors = new Map();
  let revision = 1;
  const entry = () => ({ '.tag': 'file', id: `id:${namespace}:file`, rev: `r${namespace}-${revision}`,
    name: 'plan.txt', path_lower: `${path}/plan.txt`, size: text.length });
  const notFound = () => json({ error_summary: 'path/not_found/...', error: { '.tag': 'path', path: { '.tag': 'not_found' } } }, 409);
  const fetchImpl = async (url, init) => {
    const endpoint = new URL(url).pathname.replace('/2/', '');
    const headers = new Headers(init.headers);
    const root = JSON.parse(headers.get('Dropbox-API-Path-Root') || '{".tag":"home"}');
    const ns = root['.tag'] === 'root' ? root.root : root['.tag'] === 'namespace_id' ? root.namespace_id : '100';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ endpoint, root, ns, body });
    assert.ok(!headers.has('Dropbox-API-Select-Admin') && !headers.has('Dropbox-API-Select-User'));
    if (endpoint === 'users/get_current_account') return json({ account_id: 'dbid:synthetic', root_info: {
      '.tag': team ? 'team' : 'user', root_namespace_id: team ? '200' : '100', home_namespace_id: '100', home_path: '/Member',
    } });
    if (endpoint === 'files/get_metadata') return ns === namespace || ambiguous
      ? json({ '.tag': 'folder', id: `id:${ns}:folder`, path_lower: path }) : notFound();
    if (endpoint === 'files/list_folder/longpoll') {
      assert.equal(headers.has('authorization'), false, 'longpoll is a public cursor-only endpoint');
      assert.equal(headers.has('Dropbox-API-Path-Root'), false, 'longpoll namespace is carried by the cursor');
      assert.ok(cursors.has(body.cursor), 'longpoll uses a cursor actually issued by this fake');
      return json({ changes: cursors.get(body.cursor).revision !== revision });
    }
    assert.equal(ns, namespace, 'every metadata/list/continue/download uses the selected namespace');
    if (endpoint === 'files/list_folder') {
      assert.equal(body.path, path);
      cursors.set(`c${ns}-${revision}`, { ns, revision });
      return json({ entries: [entry()], cursor: `c${ns}-${revision}`, has_more: false });
    }
    if (endpoint === 'files/list_folder/continue') {
      const prior = cursors.get(body.cursor);
      assert.ok(prior && prior.ns === ns, 'a cursor cannot cross roots');
      cursors.set(`c${ns}-${revision}`, { ns, revision });
      return json({ entries: prior.revision === revision ? [] : [entry()], cursor: `c${ns}-${revision}`, has_more: false });
    }
    if (endpoint === 'files/download') {
      const arg = JSON.parse(headers.get('Dropbox-API-Arg'));
      assert.equal(arg.path, `rev:r${ns}-${revision}`);
      return new Response(text);
    }
    assert.fail(`Unexpected synthetic endpoint ${endpoint}`);
  };
  return { calls, fetchImpl, change: () => revision++ };
}
