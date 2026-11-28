/* DAWNLAND 서비스 워커 — 오프라인 실행용 캐시.
   게임 파일을 바꿨다면 VERSION 숫자를 올려야 설치된 앱이 새 버전을 받습니다. */
const VERSION = 'dawnland-v15';
const CORE = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-180.png', 'bg/lounge.webp', 'bg/z1.webp', 'bg/z2.webp', 'bg/z3.webp', 'bg/z4.webp', 'bg/z5.webp', 'bg/z6.webp', 'pt/knight.webp', 'pt/mage.webp', 'pt/elf.webp', 'pt/knight_face.webp', 'pt/mage_face.webp', 'pt/elf_face.webp', 'pt/knight_body.webp', 'pt/knight_atk_body.webp', 'pt/mage_body.webp', 'pt/mage_atk_body.webp', 'pt/elf_body.webp', 'pt/elf_atk_body.webp'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (/^\/(ws|health|admin)/.test(url.pathname)) return;
  if (req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('.html')) {
    // 게임 본체: 새 버전 우선, 오프라인이면 캐시
    e.respondWith(fetch(req).then(res => { const copy = res.clone(); caches.open(VERSION).then(c => c.put('index.html', copy)); return res; })
      .catch(() => caches.match('index.html').then(r => r || caches.match('./'))));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
    return res;
  })));
});
