import { writeFile } from 'node:fs/promises';

const raw = process.env.TRAVERSE_API_URL?.trim();
if (!raw) {
  throw new Error('TRAVERSE_API_URL doit contenir l’URL HTTPS du service API Traverse.');
}

let api;
try {
  api = new URL(raw);
} catch {
  throw new Error('TRAVERSE_API_URL doit être une URL complète, par exemple https://traverse-api.onrender.com.');
}
if (api.protocol !== 'https:' || api.username || api.password || api.search || api.hash || (api.pathname !== '/' && api.pathname !== '')) {
  throw new Error('TRAVERSE_API_URL doit être l’URL HTTPS publique à la racine du service, sans identifiant, chemin, paramètre ni fragment.');
}

const base = api.toString().replace(/\/$/, '');
await writeFile('web/settings.js', `// Generated during the Netlify build. Do not edit this generated value.\nwindow.TRAVERSE_API = ${JSON.stringify(base)};\nwindow.TRAVERSE_TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';\n`);
console.log(`Traverse front configured for ${api.host}`);
