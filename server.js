'use strict';
/*
 * DAWNLAND 월드 서버 — 외부 의존성 없는 Node.js(>=18) 단일 파일 서버
 *
 *  HTTP
 *   GET  /                         게임 클라이언트(public/index.html)
 *   GET  /health                   상태 확인 {ok, online, uptime, auth}
 *   GET  /manifest.webmanifest, /sw.js, /icon-*.png   설치형 앱(PWA) 파일
 *   POST /admin/notice?key=KEY     본문 텍스트를 전체 공지로 송출
 *   POST /admin/mail?key=KEY       {"to":"*"|"이름","title","text","rw":{아이템ID:수량,"adena":n}} 우편 발송
 *  WS /ws  (RFC 6455 직접 구현)
 *
 * 메시지 규약: {v:1, type, from, ts, data}
 *   클라 → 서버 : hello presence chat feed save load leave
 *                hits aggro                       (권위 월드: 몬스터 타격 보고 / 도발)
 *                register login                   (정식 로그인)
 *                mail_sync mail_claim gift        (우편함 · 친구 선물)
 *                arena_card arena_find arena_result (PvP 아레나)
 *   서버 → 클라 : welcome rank notice saveok loadres error
 *                ms mhit mshot maoe mdie mphase bossev bosst   (권위 월드)
 *                authres  mail mailok mailnew giftok  arena_list arena_res
 *
 * 권위 월드 1단계: 필드 몬스터·필드 보스·레이드 보스의 위치, AI, HP, 사망, 리스폰, 보스 타이머를 서버가 계산한다.
 *   피해량은 클라이언트가 계산해 보고하고(상한·초당 예산 검사), 플레이어가 받는 피해는 클라이언트가 계산한다.
 *   몬스터 수치는 gamedata.json (클라이언트에서 추출) 을 쓴다.
 *
 * 환경 변수: PORT(8080) DATA_DIR(./data) ADMIN_KEY MAX_CLIENTS(500) BOSS_FIRST(테스트용: 첫 보스 출현까지 초)
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = +process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const MAX_CLIENTS = +process.env.MAX_CLIENTS || 500;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SAVE_DIR = path.join(DATA_DIR, 'saves');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 2 * 1024 * 1024;
const MAX_MSG = 16 * 1024;
const MAX_SAVE = 1.5 * 1024 * 1024;
const CLASSES = ['knight', 'mage', 'elf'];

fs.mkdirSync(SAVE_DIR, { recursive: true });
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------------- JSON 저장소 (원자적 쓰기, 30초 주기) ---------------- */
const stores = {};
function store(name, def) {
  const file = path.join(DATA_DIR, name + '.json');
  let data = def;
  try { data = Object.assign(def, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) {}
  stores[name] = { file, data, dirty: false };
  return data;
}
const mark = name => { stores[name].dirty = true; };
function flush(sync) {
  for (const s of Object.values(stores)) {
    if (!s.dirty) continue; s.dirty = false;
    const tmp = s.file + '.tmp', body = JSON.stringify(s.data);
    if (sync) { try { fs.writeFileSync(tmp, body); fs.renameSync(tmp, s.file); } catch (e) {} }
    else fs.writeFile(tmp, body, err => { if (!err) fs.rename(tmp, s.file, () => {}); });
  }
}
const rank = store('rank', {});
const accounts = store('accounts', {});
const mailDB = store('mail', { boxes: {}, global: [], gclaim: {}, names: {}, gifts: {} });
const arenaDB = store('arena', { cards: {} });

/* ---------------- 유틸 ---------------- */
const clampInt = (v, a, b) => Math.max(a, Math.min(b, Math.round(+v || 0)));
const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
const rnd = (a, b) => a + Math.random() * (b - a);
const cleanText = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, n);
const tokenOk = t => typeof t === 'string' && /^[a-z0-9]{16,48}$/.test(t);
const tokHash = t => crypto.createHash('sha256').update(t).digest('hex').slice(0, 40);
const saveFile = token => path.join(SAVE_DIR, tokHash(token) + '.json');
const dayKey = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 한국 시간 기준 날짜

/* ---------------- 게임 데이터 (클라이언트에서 추출) ---------------- */
let GD = null;
try { GD = JSON.parse(fs.readFileSync(path.join(__dirname, 'gamedata.json'), 'utf8')); }
catch (e) { log('gamedata.json 이 없어 몬스터 서버 판정을 끕니다.'); }
const ITEM_IDS = new Set(GD ? GD.items : []);
function cleanReward(rw) {
  const out = {};
  if (!rw || typeof rw !== 'object') return out;
  for (const [k, v] of Object.entries(rw)) {
    if (k === 'adena') out.adena = clampInt(v, 0, 1e7);
    else if (ITEM_IDS.has(k)) out[k] = clampInt(v, 0, 999);
  }
  for (const k in out) if (!out[k]) delete out[k];
  return out;
}

/* ---------------- WebSocket 프레임 처리 (RFC 6455) ---------------- */
function encodeFrame(str, opcode = 1) {
  const payload = Buffer.from(str), len = payload.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}
function makeParser(onMessage, onClose, onPing, onPong) {
  let buf = Buffer.alloc(0), frags = [], fragOp = 0;
  return chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0, op = buf[0] & 0x0f, masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(MAX_FRAME)) return onClose(1009); len = Number(big); off = 10; }
      if (len > MAX_FRAME) return onClose(1009);
      if (!masked) return onClose(1002);
      if (buf.length < off + 4 + len) return;
      const mask = buf.slice(off, off + 4), data = Buffer.from(buf.slice(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.slice(off + 4 + len);
      if (op === 8) return onClose(1000);
      if (op === 9) { onPing(data); continue; }
      if (op === 10) { onPong(); continue; }
      if (op === 0) { frags.push(data); if (fin) { const all = Buffer.concat(frags); frags = []; if (fragOp === 1) onMessage(all.toString('utf8')); } continue; }
      if (op === 1 || op === 2) { if (fin) { if (op === 1) onMessage(data.toString('utf8')); } else { fragOp = op; frags = [data]; } }
    }
  };
}

/* ---------------- 접속자 관리 ---------------- */
const clients = new Map();
let seq = 0;
const pack = (type, data, from) => encodeFrame(JSON.stringify({ v: 1, type, from: from || 'server', ts: Date.now(), data }));
function write(c, frame) { if (c.closed) return; try { c.sock.write(frame); } catch (e) { drop(c); } }
function send(c, type, data) { write(c, pack(type, data)); }
function relay(from, type, data, filter) {
  const frame = pack(type, data, from.id);
  for (const c of clients.values()) if (c !== from && !c.closed && (!filter || filter(c))) write(c, frame);
}
function broadcast(type, data) { const f = pack(type, data); for (const c of clients.values()) write(c, f); }
function inZone(zid) { const out = []; for (const c of clients.values()) if (c.info && !c.closed && c.info.zone === zid) out.push(c); return out; }
function zoneSend(zid, type, data) { const f = pack(type, data); for (const c of inZone(zid)) write(c, f); }
function drop(c, code) {
  if (c.closed) return;
  c.closed = true; clients.delete(c.id);
  try { c.sock.write(Buffer.from([0x88, 2, (code || 1000) >> 8, (code || 1000) & 255])); } catch (e) {}
  try { c.sock.destroy(); } catch (e) {}
  if (c.info) relay(c, 'leave', { name: c.info.name });
  log('leave', c.id, c.info ? c.info.name : '-', 'online', clients.size);
}
function allow(c, cost = 1) {
  const now = Date.now();
  c.bucket = Math.min(40, c.bucket + (now - c.bucketT) / 1000 * 25); c.bucketT = now;
  if (c.bucket < cost) { if (++c.strikes > 30) drop(c, 1008); return false; }
  c.bucket -= cost; return true;
}

/* ================================================================
   권위 월드 — 필드 몬스터 · 필드 보스 · 레이드
   ================================================================ */
const World = { zones: {}, uid: 0 };
function newMon(id, x, y, o) {
  const d = GD.monsters[id];
  return Object.assign({ u: ++World.uid, id, d, x, y, hx: x, hy: y, hp: d.hp, maxHp: d.hp, st: 0, tgt: null, cd: rnd(.3, 1.2), wT: rnd(0, 3), wx: x, wy: y,
    f: 1, dead: false, resp: 0, dmg: {}, atkA: 0, stun: 0, think: 0, slam: 6, phase: 1, enr: false, storm: 8, last: '' }, o || {});
}
function zoneOf(zid) {
  let z = World.zones[zid]; if (z) return z;
  const Z = GD.zones[zid]; if (!Z) return null;
  const W = Z.w * GD.tile, H = Z.h * GD.tile;
  const A = Z.area || [0, 1, 0, 1], bnd = { x0: Math.max(20, W * A[0]), x1: Math.min(W - 20, W * A[1]), y0: Math.max(30, H * A[2]), y1: Math.min(H - 14, H * A[3]) };
  const E = Z.entry ? { x: W * Z.entry[0], y: H * Z.entry[1] } : { x: 110, y: H / 2 };
  z = World.zones[zid] = { id: +zid, W, H, bnd, mons: [], boss: Z.boss, lair: Z.lair ? { x: W * Z.lair[0], y: H * Z.lair[1] } : { x: W * .84, y: H * .5 }, bossAlive: false, bossNext: Date.now() + (+process.env.BOSS_FIRST || GD.bossFirst[zid] || 200) * 1000, warned: false };
  Z.spawns.forEach(([mid, count], i) => {
    const x0 = bnd.x0 + (bnd.x1 - bnd.x0) * (.1 + i * .29), x1 = bnd.x0 + (bnd.x1 - bnd.x0) * (.1 + (i + 1) * .3);
    for (let k = 0; k < count; k++) { let x, y, t = 0; do { x = rnd(x0, Math.min(bnd.x1 - 40, x1)); y = rnd(bnd.y0 + 20, bnd.y1 - 20); t++; } while (Math.hypot(x - E.x, y - E.y) < 380 && t < 20); z.mons.push(newMon(mid, x, y)); }
  });
  return z;
}
function step(m, tx, ty, spd, dt, stop) {
  const dx = tx - m.x, dy = ty - m.y, d = Math.hypot(dx, dy);
  if (d <= stop + .5) return true;
  const s = Math.min(spd * dt, d - stop); m.x += dx / d * s; m.y += dy / d * s; if (Math.abs(dx) > 2) m.f = dx > 0 ? 1 : -1;
  return false;
}
function bossAI(z, m, alive, dt) {
  const parts = alive.filter(c => Math.hypot(c.info.x - m.x, c.info.y - m.y) < 650);
  const th = c => (m.dmg[c.info.name] || 0) + 1;
  m.think -= dt;
  if (m.think <= 0 && parts.length) {
    m.think = rnd(2, 3.2); let pk;
    if (Math.random() < .45) pk = parts.reduce((a, b) => th(b) > th(a) ? b : a);
    else { const tot = parts.reduce((s, c) => s + th(c), 0); let r = Math.random() * tot; pk = parts.find(c => (r -= th(c)) <= 0) || parts[0]; }
    m.tgt = pk.id;
  }
  m.slam -= dt;
  if (m.slam <= 0) {
    if (parts.length) { m.slam = rnd(6.5, 8.5); const t = parts[Math.floor(Math.random() * parts.length)]; zoneSend(z.id, 'maoe', { u: m.u, x: t.info.x, y: t.info.y, r: 125, t: 1.6, m: 2 }); }
    else m.slam = 2;
  }
  if (m.d.raid) {
    const r = m.hp / m.maxHp;
    if (m.phase === 1 && r < .7 || m.phase === 2 && r < .35) {
      m.phase++; zoneSend(z.id, 'mphase', { u: m.u, p: m.phase });
      const n = m.phase === 2 ? 4 : 6;
      for (let k = 0; k < n; k++) {
        const a = k / n * Math.PI * 2;
        z.mons.push(newMon((m.d.adds || ['rift_stalker', 'rift_sniper'])[k % 2], clampN(m.x + Math.cos(a) * 170, 40, z.W - 40), clampN(m.y + Math.sin(a) * 120, 40, z.H - 40),
          { add: true, st: 1, tgt: parts.length ? parts[k % parts.length].id : null }));
      }
      if (m.phase === 3) m.enr = true;
    }
    m.storm -= dt;
    if (m.phase >= 2 && m.storm <= 0) {
      m.storm = m.phase === 3 ? 7 : 10;
      for (const c of parts.slice(0, 4)) zoneSend(z.id, 'maoe', { u: m.u, x: c.info.x, y: c.info.y, r: 105, t: 1.5, m: 1.6 });
      zoneSend(z.id, 'maoe', { u: m.u, x: m.x, y: m.y, r: 190, t: 1.9, m: 1.4, storm: 1 });
    }
  }
}
function simZone(z, ps, dt, now) {
  const alive = ps.filter(c => !c.info.dead);
  for (let i = z.mons.length - 1; i >= 0; i--) {
    const m = z.mons[i], D = m.d;
    if (m.dead) {
      if (m.add || m.boss) { z.mons.splice(i, 1); continue; }
      if (now >= m.resp) Object.assign(m, newMon(m.id, m.hx + rnd(-40, 40), m.hy + rnd(-40, 40)), { hx: m.hx, hy: m.hy });
      continue;
    }
    m.atkA = Math.max(0, m.atkA - dt * 3.5);
    if (m.stun > 0) { m.stun -= dt; continue; }
    m.cd -= dt;
    if (m.st === 1) {
      const t = alive.find(c => c.id === m.tgt);
      if (!t || Math.hypot(m.x - m.hx, m.y - m.hy) > (m.boss ? 700 : 560)) {
        const alt = m.boss || m.add ? alive.find(c => Math.hypot(c.info.x - m.x, c.info.y - m.y) < 500) : null;
        if (alt) m.tgt = alt.id; else { m.st = 2; m.tgt = null; }
      }
    }
    if (m.boss && m.st === 1) bossAI(z, m, alive, dt);
    if (m.st === 0) {
      if (D.agg) { let best = null, bd = m.boss ? 260 : 190; for (const c of alive) { const d = Math.hypot(c.info.x - m.x, c.info.y - m.y); if (d < bd) { bd = d; best = c; } } if (best) { m.tgt = best.id; m.st = 1; } }
      if (m.st === 0) { m.wT -= dt; if (m.wT <= 0) { m.wT = rnd(2, 5); m.wx = m.hx + rnd(-90, 90); m.wy = m.hy + rnd(-90, 90); } step(m, m.wx, m.wy, D.speed * .45, dt, 2); }
    } else if (m.st === 1) {
      const t = alive.find(c => c.id === m.tgt); if (!t) continue;
      const tx = t.info.x, ty = t.info.y, d = Math.hypot(tx - m.x, ty - m.y), rng = D.range + (m.boss ? 6 : 0);
      if (d > rng) step(m, tx, ty, D.speed, dt, rng - 6);
      else {
        m.f = tx >= m.x ? 1 : -1;
        if (m.cd <= 0) {
          m.cd = D.atkInt * rnd(.9, 1.1) * (m.enr ? .65 : 1); m.atkA = 1;
          if (D.ranged) zoneSend(z.id, 'mshot', { u: m.u, to: t.id, k: D.proj }); else send(t, 'mhit', { u: m.u, m: 1 });
        }
      }
    } else {
      if (step(m, m.hx, m.hy, D.speed * 1.4, dt, 4)) { m.st = 0; m.hp = m.maxHp; m.dmg = {}; m.phase = 1; m.enr = false; }
      m.hp = Math.min(m.maxHp, m.hp + m.maxHp * .2 * dt);
    }
  }
  for (const m of z.mons) if (!m.dead) { m.x = clampN(m.x, z.bnd.x0, z.bnd.x1); m.y = clampN(m.y, z.bnd.y0, z.bnd.y1); }
  for (let i = 0; i < z.mons.length; i++) {
    const a = z.mons[i]; if (a.dead) continue;
    for (let j = i + 1; j < z.mons.length; j++) {
      const b = z.mons[j]; if (b.dead) continue;
      const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy), min = 20 * ((a.d.scale || 1) + (b.d.scale || 1)) / 2;
      if (d > 0 && d < min) { const k = (min - d) / 2 / d; a.x -= dx * k; a.y -= dy * k; b.x += dx * k; b.y += dy * k; }
    }
  }
}
function killMon(z, m, now) {
  m.dead = true; m.hp = 0; m.resp = now + rnd(6000, 10000); m.st = 0; m.tgt = null;
  zoneSend(z.id, 'mdie', { u: m.u, id: m.id, k: m.last, dmg: m.boss ? m.dmg : undefined, x: Math.round(m.x), y: Math.round(m.y) });
  if (m.boss) {
    z.bossAlive = false; z.warned = false; z.bossNext = now + GD.bossRespawn * 1000;
    const top = Object.entries(m.dmg).sort((a, b) => b[1] - a[1])[0];
    broadcast('bossev', { z: z.id, ev: 'kill', name: m.d.name, top: top ? top[0] : m.last, last: m.last });
    log('boss', z.id, m.d.name, 'killed by', m.last);
  }
}
function worldTick() {
  if (!GD) return;
  const now = Date.now(), dt = .1, byZone = {};
  for (const c of clients.values()) if (c.info && !c.closed && GD.zones[c.info.zone]) (byZone[c.info.zone] = byZone[c.info.zone] || []).push(c);
  for (const zid in GD.zones) {
    const Z = GD.zones[zid]; if (!Z.boss) continue; const z = zoneOf(zid);
    if (!z.bossAlive && !z.warned && now >= z.bossNext - 20000) { z.warned = true; broadcast('bossev', { z: z.id, ev: 'warn', name: GD.monsters[Z.boss].name }); }
    if (!z.bossAlive && now >= z.bossNext) {
      z.bossAlive = true; const b = newMon(Z.boss, z.lair.x + rnd(-60, 60), z.lair.y + rnd(-80, 80), { boss: true }); z.mons.push(b);
      broadcast('bossev', { z: z.id, ev: 'spawn', name: b.d.name });
    }
  }
  for (const zid in byZone) {
    const z = zoneOf(zid), ps = byZone[zid];
    simZone(z, ps, dt, now);
    const snap = z.mons.map(m => [m.u, m.id, Math.round(m.x), Math.round(m.y), Math.max(0, Math.round(m.hp)), m.maxHp, m.dead ? 2 : m.st === 0 ? 0 : 1, m.f, m.atkA > .9 ? 1 : 0, m.boss ? m.phase : 0]);
    const fr = pack('ms', { z: z.id, m: snap });
    for (const c of ps) write(c, fr);
  }
}
function applyHits(c, d) {
  if (!GD || !c.info) return;
  const z = World.zones[c.info.zone]; if (!z || +d.z !== z.id || !Array.isArray(d.h)) return;
  const now = Date.now(), cap = Math.max(300, c.info.cp * 4);
  c.budget = Math.min(c.info.cp * 30 + 4000, (c.budget || 0) + (now - (c.budgetT || now)) / 1000 * (c.info.cp * 20 + 3000)); c.budgetT = now;
  for (const h of d.h.slice(0, 60)) {
    if (!Array.isArray(h)) continue;
    const m = z.mons.find(x => x.u === h[0]); if (!m || m.dead) continue;
    if (Math.hypot(m.x - c.info.x, m.y - c.info.y) > 900) continue;
    if (h[2]) m.stun = Math.min(1.5, +h[2] || 0) * (m.boss ? .4 : 1);
    let dmg = clampInt(h[1], 0, cap); if (dmg > c.budget) dmg = Math.max(0, Math.floor(c.budget)); c.budget -= dmg; if (!dmg) continue;
    m.hp -= dmg; m.last = c.info.name; m.dmg[c.info.name] = (m.dmg[c.info.name] || 0) + dmg;
    if (m.st !== 1) { m.st = 1; m.tgt = c.id; }
    if (m.hp <= 0) killMon(z, m, now);
  }
}

/* ================================================================
   정식 로그인 (scrypt 해시)
   ================================================================ */
const scryptP = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => e ? rej(e) : res(k)));
const failLock = {};
async function auth(c, mode, d) {
  const id = String(d.id || '').toLowerCase(), pw = String(d.pw || '');
  const fail = msg => send(c, 'authres', { ok: false, mode, msg });
  if (!/^[a-z0-9_]{4,16}$/.test(id)) return fail('아이디는 영문 소문자·숫자·밑줄 4~16자입니다.');
  if (pw.length < 6 || pw.length > 64) return fail('비밀번호는 6~64자입니다.');
  c.authN = (c.authN || 0) + 1; if (c.authN > 10) return fail('시도가 너무 많습니다. 잠시 후 다시 접속하세요.');
  if (mode === 'register') {
    if (!c.token) return fail('먼저 게임에 접속해야 합니다.');
    if (accounts[id]) return fail('이미 사용 중인 아이디입니다.');
    if (Object.values(accounts).some(a => a.token === c.token)) return fail('이 기기의 진행 상황은 이미 다른 아이디에 연결되어 있습니다.');
    const salt = crypto.randomBytes(16).toString('hex'), key = await scryptP(pw, salt);
    accounts[id] = { salt, hash: key.toString('hex'), token: c.token, created: Date.now() }; mark('accounts'); flush();
    log('register', id); c.account = id;
    return send(c, 'authres', { ok: true, mode, id });
  }
  const lk = failLock[id]; if (lk && lk.until > Date.now()) return fail('로그인 실패가 반복되어 15분간 잠겼습니다.');
  const a = accounts[id];
  const key = await scryptP(pw, a ? a.salt : 'x'.repeat(32));
  if (!a || !crypto.timingSafeEqual(key, Buffer.from(a.hash, 'hex'))) {
    const f = failLock[id] = failLock[id] && failLock[id].until > Date.now() - 900000 ? failLock[id] : { n: 0, until: 0 };
    if (++f.n >= 10) { f.until = Date.now() + 900000; f.n = 0; }
    return fail('아이디 또는 비밀번호가 올바르지 않습니다.');
  }
  delete failLock[id]; c.token = a.token; c.account = id; log('login', id);
  send(c, 'authres', { ok: true, mode, id, token: a.token });
}

/* ================================================================
   우편함 · 친구 선물
   ================================================================ */
function myMail(c) {
  if (!c.token) return [];
  const h = tokHash(c.token), now = Date.now(), claimed = new Set(mailDB.gclaim[h] || []);
  const own = (mailDB.boxes[h] || []).filter(m => !m.claimed);
  const glob = mailDB.global.filter(m => !claimed.has(m.id) && (!m.until || m.until > now));
  return own.concat(glob).sort((a, b) => b.at - a.at).slice(0, 60);
}
function pushMail(h, mail) { const box = mailDB.boxes[h] = mailDB.boxes[h] || []; box.push(mail); if (box.length > 100) box.splice(0, box.length - 100); mark('mail'); }
const newMailId = () => 'm' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');

/* ================================================================
   PvP 아레나 (비동기 대전)
   ================================================================ */
function cleanCard(c, d) {
  const s = d.st || {};
  return {
    name: c.info ? c.info.name : cleanText(d.name, 12), cls: CLASSES.includes(d.cls) ? d.cls : 'knight', job: cleanText(d.job, 12), awake: !!d.awake,
    lv: clampInt(d.lv, 1, 60), cp: clampInt(d.cp, 0, 200000), costume: cleanText(d.costume, 20),
    st: { maxHp: clampInt(s.maxHp, 1, 200000), atk: clampInt(s.atk, 1, 20000), def: clampInt(s.def, 0, 20000), hit: clampInt(s.hit, 0, 2000), eva: clampInt(s.eva, 0, 2000), crit: clampN(+s.crit || 0, 0, 100), atkInt: clampN(+s.atkInt || 1, .25, 3) },
  };
}
const elo = (ra, rb, win, k) => Math.round(k * ((win ? 1 : 0) - 1 / (1 + Math.pow(10, (rb - ra) / 400))));

/* ================================================================
   메시지 처리
   ================================================================ */
function handle(c, raw) {
  if (raw.length > MAX_MSG && !raw.startsWith('{"v":1,"type":"save"')) return;
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || m.v !== 1 || typeof m.type !== 'string') return;
  const d = m.data && typeof m.data === 'object' ? m.data : {};
  if (!allow(c, m.type === 'save' ? 10 : m.type === 'register' || m.type === 'login' ? 5 : 1)) return;
  switch (m.type) {
    case 'hello': {
      if (tokenOk(d.token)) c.token = d.token;
      let savedAt = 0; if (c.token) { try { savedAt = fs.statSync(saveFile(c.token)).mtimeMs; } catch (e) {} }
      const acc = c.token ? Object.keys(accounts).find(k => accounts[k].token === c.token) : null;
      send(c, 'welcome', { id: c.id, online: clients.size, savedAt, auth: !!GD, account: acc || null, motd: '여명의 도시 월드 서버에 접속했습니다.' });
      send(c, 'rank', { entries: rankTop(80) });
      break;
    }
    case 'presence': {
      const info = {
        name: cleanText(d.name, 12) || '헌터', cls: CLASSES.includes(d.cls) ? d.cls : 'knight',
        lv: clampInt(d.lv, 1, 60), zone: clampInt(d.zone, 0, 40), x: clampInt(d.x, 0, 4000), y: clampInt(d.y, 0, 4000),
        facing: d.facing < 0 ? -1 : 1, moving: !!d.moving, glow: clampInt(d.glow, 0, 3), dead: !!d.dead,
        costume: cleanText(d.costume, 20), title: cleanText(d.title, 20), job: cleanText(d.job, 12), pet: cleanText(d.pet, 12),
        cp: clampInt(d.cp, 0, 200000), maxE: clampInt(d.maxE, 0, 15), codex: clampInt(d.codex, 0, 40), bst: clampInt(d.bst, 0, 99),
        tower: clampInt(d.tower, 0, 999), rush: clampInt(d.rush, 0, 3600), arena: clampInt(d.arena, 0, 5000),
      };
      const first = !c.info; c.info = info;
      if (first) log('join', c.id, info.name, 'online', clients.size);
      if (c.token) { const h = tokHash(c.token); if (mailDB.names[info.name] !== h) { mailDB.names[info.name] = h; mark('mail'); } }
      relay(c, 'presence', info);
      const key = info.name + '#' + info.cls, prev = rank[key];
      if (!prev || prev.cp !== info.cp || prev.lv !== info.lv || prev.maxE !== info.maxE || prev.tower !== info.tower || prev.arena !== info.arena || (info.rush && prev.rush !== info.rush)) {
        rank[key] = { name: info.name, cls: info.cls, lv: info.lv, cp: info.cp, maxE: info.maxE, codex: info.codex, bst: info.bst, tower: info.tower, rush: info.rush || (prev && prev.rush) || 0, arena: info.arena, seen: Date.now() };
        mark('rank');
      }
      break;
    }
    case 'chat': {
      const now = Date.now(); if (now - c.chatT < 900) return; c.chatT = now;
      const text = cleanText(d.text, 80); if (!text) return;
      relay(c, 'chat', { name: c.info ? c.info.name : cleanText(d.name, 12), text });
      break;
    }
    case 'feed': {
      const now = Date.now(); if (now - c.feedT < 2500) return; c.feedT = now;
      const text = cleanText(d.text, 140); if (!text) return;
      relay(c, 'feed', { name: c.info ? c.info.name : '', text });
      break;
    }
    case 'save': {
      if (!c.token) return send(c, 'error', { msg: '토큰이 없습니다.' });
      const body = JSON.stringify(d.data || null);
      if (!d.data || body.length > MAX_SAVE) return send(c, 'error', { msg: '저장 데이터가 너무 큽니다.' });
      const f = saveFile(c.token), tmp = f + '.tmp';
      fs.writeFile(tmp, body, err => {
        if (err) return send(c, 'error', { msg: '저장 실패' });
        fs.rename(tmp, f, e2 => send(c, e2 ? 'error' : 'saveok', e2 ? { msg: '저장 실패' } : { savedAt: Date.now() }));
      });
      break;
    }
    case 'load': {
      if (!c.token) return send(c, 'loadres', { none: true });
      fs.readFile(saveFile(c.token), 'utf8', (err, txt) => {
        if (err) return send(c, 'loadres', { none: true });
        try { send(c, 'loadres', { data: JSON.parse(txt) }); } catch (e) { send(c, 'loadres', { none: true }); }
      });
      break;
    }
    case 'hits': applyHits(c, d); break;
    case 'aggro': {
      if (!GD || !c.info) return; const z = World.zones[c.info.zone]; if (!z) return;
      for (const m of z.mons) if (!m.dead && Math.hypot(m.x - c.info.x, m.y - c.info.y) < 330) { m.st = 1; m.tgt = c.id; if (m.boss) m.think = clampN(+d.t || 5, 1, 8); }
      break;
    }
    case 'register': case 'login': auth(c, m.type, d).catch(() => send(c, 'authres', { ok: false, mode: m.type, msg: '서버 오류' })); break;
    case 'mail_sync': send(c, 'mail', { list: myMail(c) }); break;
    case 'mail_claim': {
      if (!c.token) return; const h = tokHash(c.token), id = String(d.id || '');
      const own = (mailDB.boxes[h] || []).find(x => x.id === id && !x.claimed);
      if (own) { own.claimed = true; mark('mail'); return send(c, 'mailok', { id, rw: own.rw }); }
      const g = mailDB.global.find(x => x.id === id && (!x.until || x.until > Date.now()));
      const cl = mailDB.gclaim[h] = mailDB.gclaim[h] || [];
      if (g && !cl.includes(id)) { cl.push(id); mark('mail'); return send(c, 'mailok', { id, rw: g.rw }); }
      send(c, 'error', { msg: '이미 받았거나 없는 우편입니다.' });
      break;
    }
    case 'gift': {
      if (!c.token || !c.info) return; const to = cleanText(d.to, 12), th = mailDB.names[to], h = tokHash(c.token);
      if (!th) return send(c, 'error', { msg: `${to}님은 이 서버에서 아직 접속 기록이 없습니다.` });
      if (th === h) return;
      const k = h + '>' + th + '>' + dayKey(); if (mailDB.gifts[k]) return send(c, 'error', { msg: '오늘은 이미 선물을 보냈습니다.' });
      mailDB.gifts[k] = 1;
      pushMail(th, { id: newMailId(), from: c.info.name, title: '친구 선물', text: `${c.info.name}님이 응원을 보냈습니다.`, rw: { adena: 300, pet_snack: 1 }, at: Date.now() });
      send(c, 'giftok', { to });
      for (const x of clients.values()) if (x.token && tokHash(x.token) === th) send(x, 'mailnew', { from: c.info.name });
      break;
    }
    case 'arena_card': {
      if (!c.info) return; const card = cleanCard(c, d), key = card.name + '#' + card.cls;
      const prev = arenaDB.cards[key];
      arenaDB.cards[key] = { card, rating: prev ? prev.rating : 1000, w: prev ? prev.w : 0, l: prev ? prev.l : 0, at: Date.now(), tok: c.token ? tokHash(c.token) : '' };
      mark('arena'); send(c, 'arena_res', { rating: arenaDB.cards[key].rating, w: arenaDB.cards[key].w, l: arenaDB.cards[key].l });
      break;
    }
    case 'arena_find': {
      if (!c.info) return; const me = c.info.name + '#' + c.info.cls, myR = arenaDB.cards[me] ? arenaDB.cards[me].rating : 1000;
      const list = Object.entries(arenaDB.cards).filter(([k, v]) => k !== me && (!c.token || v.tok !== tokHash(c.token)))
        .sort((a, b) => Math.abs(a[1].rating - myR) - Math.abs(b[1].rating - myR)).slice(0, 12).sort(() => Math.random() - .5).slice(0, 3)
        .map(([k, v]) => Object.assign({ key: k, rating: v.rating }, v.card));
      send(c, 'arena_list', { list });
      break;
    }
    case 'arena_result': {
      if (!c.info) return; const now = Date.now(); if (now - (c.arenaT || 0) < 15000) return; c.arenaT = now;
      const me = c.info.name + '#' + c.info.cls, A = arenaDB.cards[me], B = arenaDB.cards[String(d.opp || '')];
      if (!A || !B || A === B) return;
      const win = !!d.win, da = elo(A.rating, B.rating, win, 32);
      A.rating = Math.max(0, A.rating + da); B.rating = Math.max(0, B.rating - Math.round(da / 2));
      if (win) { A.w++; B.l++; } else { A.l++; B.w++; }
      mark('arena'); send(c, 'arena_res', { rating: A.rating, w: A.w, l: A.l, delta: da });
      break;
    }
    case 'leave': drop(c); break;
  }
}
function rankTop(n) {
  const all = Object.values(rank), by = k => all.slice().sort((a, b) => (b[k] || 0) - (a[k] || 0)).slice(0, n);
  const seen = new Set(), out = [];
  for (const e of [...by('cp'), ...by('tower'), ...by('arena'), ...all.filter(e => e.rush).sort((a, b) => a.rush - b.rush).slice(0, n)]) { const k = e.name + '#' + e.cls; if (!seen.has(k)) { seen.add(k); out.push(e); } }
  return out;
}

/* ---------------- HTTP ---------------- */
let indexCache = null;
function readBody(req, max, cb) { let body = ''; req.on('data', ch => { body += ch; if (body.length > max) req.destroy(); }); req.on('end', () => cb(body)); }
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const admin = () => { if (!ADMIN_KEY || url.searchParams.get('key') !== ADMIN_KEY) { res.writeHead(403); res.end('forbidden'); return false; } return true; };
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, online: clients.size, uptime: Math.round(process.uptime()), auth: !!GD }));
  }
  if (url.pathname === '/admin/notice' && req.method === 'POST') {
    if (!admin()) return;
    return readBody(req, 2000, body => { const text = cleanText(body, 200); if (text) { broadcast('notice', { text }); log('notice', text); } res.writeHead(200); res.end('ok'); });
  }
  if (url.pathname === '/admin/mail' && req.method === 'POST') {
    if (!admin()) return;
    return readBody(req, 8000, body => {
      let j; try { j = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end('JSON 형식이 아닙니다.'); }
      const mail = { id: newMailId(), from: '운영팀', title: cleanText(j.title, 40) || '운영팀 우편', text: cleanText(j.text, 300), rw: cleanReward(j.rw), at: Date.now() };
      if (j.to === '*') { mail.until = Date.now() + (clampInt(j.days, 1, 60) || 14) * 86400e3; mailDB.global.push(mail); mark('mail'); broadcast('mailnew', { from: '운영팀' }); }
      else { const h = mailDB.names[cleanText(j.to, 12)]; if (!h) { res.writeHead(404); return res.end('그 이름의 접속 기록이 없습니다.'); } pushMail(h, mail); for (const x of clients.values()) if (x.token && tokHash(x.token) === h) send(x, 'mailnew', { from: '운영팀' }); }
      flush(); log('mail', j.to, mail.title, JSON.stringify(mail.rw)); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, id: mail.id, rw: mail.rw }));
    });
  }
  const STATIC = { '/manifest.webmanifest': 'application/manifest+json', '/sw.js': 'application/javascript; charset=utf-8', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/icon-180.png': 'image/png' };
  if (/^\/(bg|pt|mon)\/[a-z0-9_-]{1,24}\.webp$/.test(url.pathname)) STATIC[url.pathname] = 'image/webp';
  if (STATIC[url.pathname]) {
    fs.readFile(path.join(PUBLIC_DIR, url.pathname.slice(1)), (err, buf) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'content-type': STATIC[url.pathname], 'cache-control': url.pathname === '/sw.js' ? 'no-cache' : 'public, max-age=86400' });
      res.end(buf);
    });
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    try { if (!indexCache || process.env.NODE_ENV !== 'production') indexCache = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')); }
    catch (e) { res.writeHead(500); return res.end('public/index.html 이 없습니다.'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(indexCache);
  }
  res.writeHead(404); res.end('not found');
});

server.on('upgrade', (req, sock) => {
  const url = new URL(req.url, 'http://x'), key = req.headers['sec-websocket-key'];
  if (url.pathname !== '/ws' || !key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { sock.destroy(); return; }
  if (clients.size >= MAX_CLIENTS) { sock.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  const c = { id: 'u' + (++seq).toString(36) + crypto.randomBytes(3).toString('hex'), sock, info: null, token: null, closed: false,
    bucket: 40, bucketT: Date.now(), budget: 3000, budgetT: Date.now(), strikes: 0, chatT: 0, feedT: 0, alive: true };
  clients.set(c.id, c);
  const parse = makeParser(t => handle(c, t), code => drop(c, code),
    data => { try { sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data])); } catch (e) {} },
    () => { c.alive = true; });
  sock.on('data', ch => { c.alive = true; parse(ch); });
  sock.on('close', () => drop(c));
  sock.on('error', () => drop(c));
});

setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) { drop(c, 1001); continue; }
    c.alive = false; try { c.sock.write(Buffer.from([0x89, 0])); } catch (e) { drop(c); }
  }
}, 30000);
setInterval(worldTick, 100);
setInterval(() => {
  if (!GD || !clients.size) return; const now = Date.now();
  broadcast('bosst', { list: Object.values(World.zones).filter(z => z.boss).map(z => [z.id, z.bossAlive ? 1 : 0, Math.max(0, Math.round((z.bossNext - now) / 1000))]) });
}, 2000);
setInterval(() => { if (clients.size) broadcast('rank', { entries: rankTop(80) }); }, 15000);
setInterval(() => flush(), 30000);
process.on('SIGTERM', () => { flush(true); process.exit(0); });
process.on('SIGINT', () => { flush(true); process.exit(0); });

if (GD) for (const zid in GD.zones) zoneOf(zid);
server.listen(PORT, () => log(`DAWNLAND server listening on :${PORT} (data: ${DATA_DIR}, 권위 월드 ${GD ? 'ON' : 'OFF'})`));
