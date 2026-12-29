// Makes a copy of the built site that works at https://jazpaj.github.io/above-the-norm/, for showing
// changes before they go live. Run build_site.mjs first, then: node _generator/build_preview.mjs <out dir>
// Only pages, scripts and styles are written; images are the same files as the site's.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url)), out = process.argv[2];
if (!out) throw Error('Usage: node _generator/build_preview.mjs <out dir>');
const BASE = '/above-the-norm';
const skip = new Set(['_generator', 'mail', 'node_modules', 'assets']);

const pages = [];
async function walk(dir) {
  for (const e of await readdir(join(root, dir), { withFileTypes: true })) {
    if (e.name.startsWith('.') || / \d+(\.|$)/.test(e.name) || (!dir && skip.has(e.name))) continue;
    if (e.isDirectory()) await walk(join(dir, e.name));
    else if (e.name === 'index.html') pages.push(join(dir, e.name));
  }
}
await walk('');
const routes = [...new Set(pages.map(p => p.split('/')[0]).filter(p => p !== 'index.html'))];
const paths = new RegExp('(["\'`(])/(?=(?:' + [...routes, 'assets', 'api'].join('|') + ')(?:[/"\'`?#$]))', 'g');
const rebase = s => s.replace(paths, `$1${BASE}/`).replaceAll('href="/"', `href="${BASE}/"`).replaceAll('"/${', `"${BASE}/\${`).replaceAll('${location.origin}/assets', '${location.origin}' + BASE + '/assets');

async function put(file, text) {
  await mkdir(dirname(join(out, file)), { recursive: true });
  await writeFile(join(out, file), text);
}
const hashes = {};
for (const name of await readdir(join(root, 'assets'))) {
  if (!/^[\w-]+\.(js|css)$/.test(name)) continue;
  let s = rebase(await readFile(join(root, 'assets', name), 'utf8'));
  // Page routing reads the address without the preview folder.
  s = s.replaceAll('.test(location.pathname)', `.test(location.pathname.replace('${BASE}',''))`).replaceAll('= location.pathname.split', `= location.pathname.replace('${BASE}','').split`);
  hashes[name] = createHash('md5').update(s).digest('hex').slice(0, 10);
  await put('assets/' + name, s);
}
// No analytics or search listing, and no server: orders and forms answer with a note instead.
const head = `<meta name="robots" content="noindex,nofollow">
  <script>
    const realFetch = window.fetch;
    window.fetch = (url, options) => String(url).includes('${BASE}/api/')
      ? Promise.resolve(new Response(JSON.stringify({ok:false,error:'This is a preview. Payments and forms work on the live site.'}),{status:503,headers:{'content-type':'application/json'}}))
      : realFetch(url, options);
  </script>`;
for (const page of pages) {
  let s = await readFile(join(root, page), 'utf8');
  s = s.replace(/\s*<script async src="https:\/\/www\.googletagmanager[\s\S]*?<\/script>\s*<script>[\s\S]*?<\/script>/, '').replace(/\s*<meta name="robots"[^>]*>/, '');
  if (s.includes('googletagmanager')) throw Error('Analytics left in ' + page);
  s = rebase(s).replace('<meta charset="utf-8">', '<meta charset="utf-8">\n  ' + head)
    .replace(/(assets\/([\w-]+\.(?:js|css))\?v=)\w+/g, (m, a, name) => a + (hashes[name] || ''));
  await put(page, s);
  if (page === 'index.html') await put('404.html', s);
}
await put('.nojekyll', '');
console.log(`Preview: ${pages.length} pages.`);
