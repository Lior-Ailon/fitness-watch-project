/* Keeps a copy of the board on the computer, so the installed app opens without the internet.
   With a connection the newest files are always used; the copy is for when there is none (or it is very slow).
   Workouts and trainees are not here: the board keeps those itself. */
'use strict';
const CACHE = 'board-v1', FONTS = 'fonts-v1';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'css/style.css', 'js/core.js', 'js/demo.js', 'js/ble.js', 'js/charts.js',
  'js/ui.js', 'js/history.js', 'js/main.js', 'js/install.js', 'icons/icon-192.png', 'icons/icon-512.png'];
const WAIT = 4000;                   // a slow network must not hold the board back at the start of a workout

const isFont = url => url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';

self.addEventListener('install', e => e.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll(FILES.map(f => new Request(f, { cache: 'reload' })));
  try { await keepFonts(); } catch (x) { /* no fonts now: they are kept when the page asks for them */ }
  await self.skipWaiting();
})()));

self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (/^(board|fonts)-/.test(k) && k !== CACHE && k !== FONTS) await caches.delete(k);
  await self.clients.claim();
})()));

/** The font list named in the page, and the font files it points to. */
async function keepFonts() {
  const page = await (await caches.match('index.html')).text();
  const m = page.match(/https:\/\/fonts\.googleapis\.com\/css2[^"]+/);
  if (!m) return;
  const cache = await caches.open(FONTS), css = await fetch(m[0]);
  if (!css.ok) return;
  await cache.put(m[0], css.clone());
  const files = [...new Set((await css.text()).match(/https:\/\/fonts\.gstatic\.com\/[^)]+/g) || [])];
  await Promise.all(files.map(async f => { const r = await fetch(f); if (r.ok) await cache.put(f, r); }));
}

async function fontFirst(req) {
  const kept = await caches.match(req.url);
  if (kept) return kept;
  const r = await fetch(req.url);
  if (r.ok) (await caches.open(FONTS)).put(req.url, r.clone());
  return r;
}

async function newestFirst(req, e) {
  const cache = await caches.open(CACHE);
  const kept = () => cache.match(req, { ignoreSearch: true });
  const net = fetch(req, { cache: 'no-cache' }).then(async r => { if (r.ok) await cache.put(req.url.split('?')[0], r.clone()); return r; });
  e.waitUntil(net.catch(() => {}));
  try {
    const r = await Promise.race([net, new Promise(res => setTimeout(res, WAIT, null))]);
    if (r && r.ok) return r;
    return (await kept()) || r || await net;
  } catch (x) {
    const k = await kept();
    if (k) return k;
    throw x;
  }
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (isFont(url)) { e.respondWith(fontFirst(e.request)); return; }
  // Only the board's own files. The studio server's /api and the local bridge always go to the network.
  if (!url.href.startsWith(self.registration.scope)) return;
  const path = url.href.slice(self.registration.scope.length).split(/[?#]/)[0];
  if (path === '' || FILES.includes(path)) e.respondWith(newestFirst(e.request, e));
});
