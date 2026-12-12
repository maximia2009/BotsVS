import assert from 'node:assert/strict';

// Native workerd fixtures read the proof a browser would submit, not the CSRF cookie.
export const playerProof = html => {
  const proof = html.match(/data-presence-csrf="([\w-]+)"/)?.[1];
  assert(proof, 'missing player action proof');
  return proof;
};
export function playerFormProof(request) {
  const cached = new WeakMap();
  return async (jar, path, fields) => {
    if (fields?._csrf !== undefined) return fields._csrf;
    if (!fields || !/^\/play\/(play|resign|leave|heartbeat|ready)$/.test(path)) return jar.get('csrf') ?? '';
    const token = jar.get('player');
    const old = cached.get(jar);
    if (old && old.token === token) return old.proof;
    const proof = playerProof((await (await request(jar, '/play/status')).json()).html);
    cached.set(jar, { token, proof });
    return proof;
  };
}
