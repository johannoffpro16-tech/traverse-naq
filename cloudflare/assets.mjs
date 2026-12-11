const utf8 = new TextEncoder();

function fnv(id) {
  let hash = 0x811c9dc5;
  for (const byte of utf8.encode(id)) {
    hash = Math.imul(hash ^ byte, 0x01000193);
  }
  return hash >>> 0;
}

export const bucket = id => (fnv(id) & 4095).toString(16).padStart(4, '0');
export const aliasBucket = id => (fnv(id) & 15).toString(16);

export async function sha256(id) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(id)));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

const requestCache = new WeakMap();

async function loadAsset(env, path) {
  const response = await env.ASSETS.fetch(new URL(path, 'https://assets.internal').href);
  if (response.status === 404) return null;
  if (!response.ok) throw Object.assign(new Error('Données régionales indisponibles.'), { status: 503 });
  return response.json();
}

export async function assetJSON(env, path, { optional = false } = {}) {
  let entries = requestCache.get(env);
  if (!entries) requestCache.set(env, entries = new Map());
  if (!entries.has(path)) entries.set(path, loadAsset(env, path));
  const result = await entries.get(path);
  if (result === null && !optional) {
    throw Object.assign(new Error('Données régionales incomplètes.'), { status: 503 });
  }
  return result;
}

export function readAsset(env, path) {
  return assetJSON(env, path, { optional: true });
}
