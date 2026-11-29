/* DAWNLAND 서비스 워커 — 오프라인 실행용 캐시.
   게임 파일을 바꿨다면 VERSION 숫자를 올려야 설치된 앱이 새 버전을 받습니다. */
const VERSION = 'dawnland-v19';
const CORE = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-180.png', 'bg/lounge.webp', 'bg/z1.webp', 'bg/z2.webp', 'bg/z3.webp', 'bg/z4.webp', 'bg/z5.webp', 'bg/z6.webp', 'pt/knight.webp', 'pt/mage.webp', 'pt/elf.webp', 'pt/knight_face.webp', 'pt/mage_face.webp', 'pt/elf_face.webp', 'pt/knight_body.webp', 'pt/knight_atk_body.webp', 'pt/mage_body.webp', 'pt/mage_atk_body.webp', 'pt/elf_body.webp', 'pt/elf_atk_body.webp','mon/bandit.webp', 'mon/raider.webp', 'mon/bandit_archer.webp', 'mon/boss_redhand.webp', 'mon/tomb_robber.webp', 'mon/merc_spear.webp', 'mon/merc_xbow.webp', 'mon/boss_bark.webp', 'mon/cultist.webp', 'mon/dark_priest.webp', 'mon/executioner.webp', 'mon/boss_morgan.webp', 'mon/fallen_knight.webp', 'mon/cursed_guard.webp', 'mon/warlock.webp', 'mon/boss_balthazar.webp', 'mon/rift_stalker.webp', 'mon/rift_sniper.webp', 'mon/rift_juggernaut.webp', 'mon/raid_nox.webp', 'mon/gala_crasher.webp', 'mon/gala_paparazzi.webp', 'mon/gala_exec.webp', 'mon/raid_chair.webp', 'mon/npc_harin.webp', 'mon/npc_serin.webp', 'mon/npc_mir.webp', 'pt/face_harin.webp', 'pt/face_serin.webp', 'pt/face_mir.webp', 'pt/face_balt.webp', 'pt/face_nox.webp', 'pt/face_chair.webp'];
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
