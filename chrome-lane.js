#!/usr/bin/env node
'use strict';
/*
 chrome-lane v2 (CDP) — satu sesi Cowork = satu window Chrome ROBOT (profil terpisah), satu lane = satu tab,
 dialamatkan HANYA lewat target id. Tidak ada perintah yang menyentuh "tab aktif"/"window depan" kecuali `show`
 yang memang untuk login manual. Jalan identik di macOS, Windows, Linux.

 Semua output: SATU baris JSON di stdout. Gagal = {"ok":false,"error":...} + exit code 1.

 ENV / flag:
   --owner <x> | CHROME_LANE_OWNER   identitas sesi (wajib untuk new/load/js/text/url/close/show/lock/unlock)
   CHROME_LANE_PORT                  default 9222
   CHROME_LANE_BIN                   path chrome (override auto-detect)
   CHROME_LANE_PROFILE               default ~/.chrome-lanes/profile  (user-data-dir Chrome robot)
   CHROME_LANE_DIR                   default ~/.chrome-lanes            (lock & registry)
   CHROME_LANE_STALE                 detik host-lock dianggap basi, default 600
   CHROME_LANE_EXTRA_ARGS            argumen tambahan saat launch Chrome, dipisah spasi (mis. "--headless=new")
   CHROME_LANE_LOCK_PID              pid proses pemegang host-lock (mis. $$ shell pemanggil). Kalau proses itu mati,
                                     lock langsung dianggap basi — tidak ada lagi lock tertinggal yang memblokir sesi lain.
   CHROME_LANE_SHOP_WAIT             detik maksimum menunggu giliran origin terjaga (default 900)

 MULTI-SESI DI SITUS MULTI-AKUN (account guard)
   Beberapa situs menyimpan "akun aktif" di cookie profil, jadi dua sesi di profil yang sama bisa saling
   memindah akun. Solusinya GILIRAN + KLAIM, aktif bila CHROME_LANE_GUARD_ORIGIN diisi:
   - Tiap OWNER punya klaim akun (toko-<owner>.json): akun yang aktif saat panggilan pertamanya, atau hasil
     `shop <id>`. Setiap `js`/`load`/`text` di lane origin itu otomatis: ambil host-lock giliran -> baca akun
     aktif (skrip probe) -> bukan akun klaim: TOLAK dengan kode TOKO_BEDA (tidak ada kode yang jalan) ->
     cocok: jalankan -> catat akun aktif sebagai klaim -> lepas lock.
   - chrome-lane TIDAK pernah memindah akun sendiri; pindah akun = tanggung jawab driver di atasnya.
   CHROME_LANE_GUARD_ORIGIN          origin yang dijaga, mis. https://seller.example.com (kosong = fitur mati)
   CHROME_LANE_GUARD_LOCK            nama host-lock giliran (default "guarded")
   CHROME_LANE_ACCOUNT_PROBE         file JS (ekspresi async) yang mengembalikan {id,name} akun aktif, atau null
*/
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const { spawn } = require('child_process');

function out(o) { process.stdout.write(JSON.stringify(o) + '\n'); }
function fail(msg, extra) { out(Object.assign({ ok: false, error: String(msg && msg.message || msg) }, extra || {})); process.exit(1); }

let CDP;
try { CDP = require('chrome-remote-interface'); }
catch (e) { fail('modul chrome-remote-interface belum terpasang. Jalankan `npm install` di folder chrome-lane.'); }

// ---------- konfigurasi ----------
const HOST = '127.0.0.1';
const PORT = Number(process.env.CHROME_LANE_PORT || 9222);
const LANES = process.env.CHROME_LANE_DIR || path.join(os.homedir(), '.chrome-lanes');
const PROFILE = process.env.CHROME_LANE_PROFILE || path.join(os.homedir(), '.chrome-lanes', 'profile');
const STALE = Number(process.env.CHROME_LANE_STALE || 600);
// Host-lock hidup jauh lebih lama daripada lock lane yatim: burst 1.000+ request dengan
// jeda 400 ms rutin melewati 10 menit. Dipisah supaya gc lane tetap agresif tapi lock
// host tidak direbut sesi lain di tengah burst.
const LOCK_STALE = Number(process.env.CHROME_LANE_LOCK_STALE || 3600);
const SHOP_WAIT = Number(process.env.CHROME_LANE_SHOP_WAIT || 900);
const SC_ORIGIN = process.env.CHROME_LANE_GUARD_ORIGIN || '';
const GUARD_LOCK = process.env.CHROME_LANE_GUARD_LOCK || 'guarded';
const isSC = (u) => !!SC_ORIGIN && typeof u === 'string' && u.startsWith(SC_ORIGIN + '/');
fs.mkdirSync(LANES, { recursive: true });

// ---------- argumen ----------
const argv = process.argv.slice(2);
let OWNER = process.env.CHROME_LANE_OWNER || '';
const pos = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--owner') { OWNER = argv[++i] || ''; }
  else if (argv[i].startsWith('--owner=')) { OWNER = argv[i].slice(8); }
  else pos.push(argv[i]);
}
const cmd = pos.shift() || 'help';

// ---------- util ----------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function withTimeout(p, ms, label) {
  let t; const to = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} timeout ${ms / 1000}s`)), ms); });
  return Promise.race([p, to]).finally(() => clearTimeout(t));
}
function httpJson(p, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: HOST, port: PORT, path: p, timeout: timeoutMs }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('respons bukan JSON dari ' + p)); } });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout ' + p)); });
    req.on('error', reject);
  });
}
async function chromeUp() { try { return await httpJson('/json/version'); } catch (e) { return null; } }
function needOwner() { if (!OWNER) fail('owner belum di-set. Pakai: chrome-lane --owner <nama-skill>-<YYYYMMDD-HHMM> <cmd> ...'); }
const lockPath = (id) => path.join(LANES, id + '.lock');
function readLock(id) {
  try { return JSON.parse(fs.readFileSync(lockPath(id), 'utf8')); } catch (e) { return null; }
}
function checkOwner(id) {
  const l = readLock(id);
  if (!l) fail(`lane ${id} tidak punya lock — bukan lane chrome-lane, atau sudah ditutup`);
  if (l.owner !== OWNER) fail(`lane ${id} milik '${l.owner}', kamu '${OWNER}' — dilarang menyentuh lane sesi lain`);
  return l;
}
// Daftar lock lane (bukan host-lock) yang terdaftar saat ini.
function laneLocks() {
  try {
    return fs.readdirSync(LANES)
      .filter(f => f.endsWith('.lock') && !f.startsWith('host-'))
      .map(f => ({ id: f.slice(0, -5), lock: readLock(f.slice(0, -5)) }))
      .filter(x => x.lock);
  } catch (e) { return []; }
}
// Sesi yang masih memegang lane dianggap HIDUP — host-locknya tidak boleh direbut
// walaupun sudah lewat LOCK_STALE. Yang basi beneran adalah sesi yang lanenya sudah hilang.
function ownerMasihHidup(owner) {
  return !!owner && laneLocks().some(x => x.lock.owner === owner);
}
// Catat waktu pakai terakhir lane (dipakai `rapikan` untuk menutup lane yang ditinggal sesi mati/lupa close).
function sentuhLane(id) {
  const l = readLock(id); if (!l) return;
  l.pakai = new Date().toISOString();
  try { fs.writeFileSync(lockPath(id), JSON.stringify(l)); } catch (e) {}
}
const idleLaneDtk = (l) => Math.round((Date.now() - Date.parse(l.pakai || l.created || 0)) / 1000);
// SESI MASIH AKTIF? (patch 23 Nov 2026, permintaan user: rapikan 1 jam hanya boleh menutup lane yang BENAR-BENAR menganggur,
// jangan sampai mengganggu engine). Lane tidak ditutup bila salah satu benar:
//  1. owner berakhiran "-tetap" (lane permanen, mis. wa-web-tetap);
//  2. owner memegang host-lock apa pun yang belum basi;
//  3. sesi (QK_SESI yang termuat di owner) memegang antrean js/qk/.antre-*.lock dengan pid hidup;
//  4. folder js/qk/.sesi/<S> disentuh engine dalam jendela idle (tiap panggilan driver menulis ke sana);
//  5. ada penanda js/qk/.sesi/<S>/.tahan berisi epoch ms > sekarang (job panjang tanpa sentuh lane: tulis Date.now()+durasi).
const QK_DIR = path.join(__dirname, 'js', 'qk');
function pidHidup(pid) { try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function sesiDariOwner(owner) {
  if (!owner) return null;
  let nama = []; try { nama = fs.readdirSync(path.join(QK_DIR, '.sesi')); } catch (e) {}
  return nama.filter(n => n.length >= 12 && owner.includes(n)).sort((a, b) => b.length - a.length)[0] || null;
}
function alasanAktif(owner, idleDtk) {
  if (!owner) return null;
  if (/(^|-)tetap$/.test(owner)) return 'tetap';
  try {
    for (const f of fs.readdirSync(LANES)) if (f.startsWith('host-') && f.endsWith('.lock')) {
      const n = f.slice(5, -5); const m = hostLockMeta(n);
      if (m && m.owner === owner && !lockBasi(n, m)) return 'host-lock ' + n;
    }
  } catch (e) {}
  const S = sesiDariOwner(owner);
  try {
    for (const f of fs.readdirSync(QK_DIR)) if (f.startsWith('.antre-') && f.endsWith('.lock')) {
      let o = null; try { o = JSON.parse(fs.readFileSync(path.join(QK_DIR, f), 'utf8')); } catch (e) {}
      if (o && o.pid && pidHidup(o.pid) && ((S && o.sesi === S) || (o.sesi && owner.includes(o.sesi)))) return 'antre ' + f.slice(7, -5);
    }
  } catch (e) {}
  if (S) {
    const d = path.join(QK_DIR, '.sesi', S);
    try { if ((Date.now() - fs.statSync(d).mtimeMs) / 1000 < idleDtk) return 'sesi aktif ' + S; } catch (e) {}
    try { const t = Number(fs.readFileSync(path.join(d, '.tahan'), 'utf8').trim()); if (t > Date.now()) return 'tahan s/d ' + new Date(t).toISOString(); } catch (e) {}
  }
  return null;
}
// Lane yang tab-nya masih ada di Chrome robot (ts = targets()). Lock tanpa tab = yatim.
function laneHidup(ts) { const ids = new Set(ts.map(t => t.id)); return laneLocks().filter(x => ids.has(x.id)); }
// Tutup satu lane apa pun owner-nya (dipakai akhiri/rapikan — BUKAN untuk menutup lane sesi lain yang aktif).
async function tutupLane(b, id) {
  let tab = false;
  if (b) { try { await b.Target.closeTarget({ targetId: id }); tab = true; } catch (e) {} }
  try { fs.unlinkSync(lockPath(id)); } catch (e) {}
  return tab;
}
// Quit Chrome robot di port ini kalau tidak ada lane hidup & tidak ada host-lock dipegang proses hidup.
// Robot jalur 1 (port 9222, profil default) TIDAK di-quit otomatis (patch 12 Okt 2026): robot ini menampung
// ekstensi Claude in Chrome (CIC robot). Kalau di-quit, CIC putus dan sesi berikutnya "tidak menemukan browser".
// Berlaku untuk SEMUA pemanggil (akhiri / rapikan / selesai.sh / versi skill lama). Izinkan: CHROME_LANE_QUIT_J1=1
// (mis. sebelum pindah ke Control Chrome). `quit` manual tidak terkena aturan ini.
const JALUR1 = PORT === 9222 && !process.env.CHROME_LANE_PROFILE;
// JAGA-TAB (10 Nov 2026, permintaan user): file penanda <LANES>/jaga-tab (lokal per mesin & per robot, tidak di-commit)
// = tab non-lane di robot ini TIDAK ditutup otomatis oleh `rapikan`/`sweep` meski menganggur — user yang membersihkan sendiri.
// Lane milik sesi Claude tetap dirapikan. Cabut: hapus file penanda.
const jagaTab = () => fs.existsSync(path.join(LANES, 'jaga-tab'));
async function quitKalauKosong() {
  if (JALUR1 && !process.env.CHROME_LANE_QUIT_J1) return { quit: false, alasan: 'jalur 1 dijaga hidup untuk CIC robot (CHROME_LANE_QUIT_J1=1 untuk paksa)' };
  if (!(await chromeUp())) return { quit: false, alasan: 'robot sudah mati' };
  if (fs.existsSync(path.join(LANES, 'boot.lock'))) return { quit: false, alasan: 'sesi lain sedang ensure' };
  const ts = await targets();
  const sisa = laneHidup(ts);
  if (sisa.length) return { quit: false, alasan: `${sisa.length} lane masih hidup`, pemilik: [...new Set(sisa.map(x => x.lock.owner))] };
  const kunci = fs.readdirSync(LANES).filter(f => f.startsWith('host-') && f.endsWith('.lock'))
    .map(f => f.slice(5, -5)).filter(n => !lockBasi(n, hostLockMeta(n)));
  if (kunci.length) return { quit: false, alasan: 'host-lock masih dipegang: ' + kunci.join(',') };
  const b = await browser();
  try { await b.Browser.close(); } catch (e) {} finally { try { await b.close(); } catch (e) {} }
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) { if (!(await chromeUp())) return { quit: true }; await sleep(300); }
  return { quit: false, alasan: 'Chrome robot tidak mau tutup dalam 10s' };
}

// ---------- host-lock (atomic, self-healing) ----------
// Meta ditulis di direktori sementara lalu di-rename → lock tidak pernah terlihat tanpa meta
// (dulu: mkdir lalu tulis meta; sesi lain yang membaca di sela itu melihat at=0 dan merebutnya).
function pidHidup(pid) { if (!pid) return null; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function hostLockDir(name) { return path.join(LANES, 'host-' + name + '.lock'); }
function hostLockMeta(name) { try { return JSON.parse(fs.readFileSync(path.join(hostLockDir(name), 'meta.json'), 'utf8')); } catch (e) { return null; } }
function lockBasi(name, m) {
  const d = hostLockDir(name);
  if (!m) {                                   // lock format lama / sedang ditulis: beri tenggang 30 dtk
    let at = 0; try { at = fs.statSync(d).mtimeMs / 1000; } catch (e) { return true; }
    return Date.now() / 1000 - at > 30;
  }
  if (m.pid && pidHidup(m.pid) === false) return true;   // proses pemegang sudah mati → basi seketika
  return Date.now() / 1000 - (m.at || 0) > LOCK_STALE && !ownerMasihHidup(m.owner);
}
// Slot per host-lock: lock tertentu boleh dipegang N panggilan paralel lintas sesi (default 1).
// Contoh: CHROME_LANE_SLOTS='{"api-x":3}'.
const SLOT = Object.assign({}, (() => { try { return JSON.parse(process.env.CHROME_LANE_SLOTS || '{}'); } catch (e) { return {}; } })());
const slotNames = (name) => { const n = Number(SLOT[name]) || 1; return n <= 1 ? [name] : Array.from({ length: n }, (_, i) => `${name}#${i + 1}`); };
// Re-entrant hanya untuk OWNER yang sama DAN rantai proses yang sama (driver $$ → chrome-lane js di dalamnya).
// Dua panggilan paralel dari sesi yang sama (pid beda) tetap antre.
const milikku = (m, pid) => m && m.owner === OWNER && (!m.pid || m.pid === pid || m.pid === process.ppid);
async function ambilLock(name, tmo, pid) {
  const names = slotNames(name); let waited = 0;
  for (;;) {
    for (const nm of names) if (milikku(hostLockMeta(nm), pid)) return { baru: false, waited, nama: nm };
    for (const nm of names) {
      const d = hostLockDir(nm);
      for (let coba = 0; coba < 2; coba++) {
        const tmp = d + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
        fs.mkdirSync(tmp);
        fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ owner: OWNER, at: Math.floor(Date.now() / 1000), pid: pid || null }));
        try { fs.renameSync(tmp, d); return { baru: true, waited, nama: nm }; }
        catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); }
        if (lockBasi(nm, hostLockMeta(nm))) { fs.rmSync(d, { recursive: true, force: true }); continue; }
        break;
      }
    }
    if (waited >= tmo) {
      const pem = names.map(nm => (hostLockMeta(nm) || {}).owner).filter(Boolean);
      const e = new Error(`lock ${name}: timeout ${tmo}s, dipegang ${pem.map(x => `'${x}'`).join(', ')}` +
        (pem.some(ownerMasihHidup) ? ' (sesi itu masih bekerja — tunggu, jangan hapus lock-nya)' : ''));
      e.extra = { pemegang: pem }; throw e;
    }
    await sleep(1000); waited++;
  }
}
function lepasLock(name, pid) {
  for (const nm of slotNames(name)) {
    const m = hostLockMeta(nm);
    if (m && milikku(m, pid)) { fs.rmSync(hostLockDir(nm), { recursive: true, force: true }); return true; }
  }
  return false;
}

// ---------- klaim akun origin terjaga per OWNER ----------
const klaimPath = (o) => path.join(LANES, 'toko-' + String(o).replace(/[^\w.-]/g, '_') + '.json');
function bacaKlaim(o = OWNER) { try { return JSON.parse(fs.readFileSync(klaimPath(o), 'utf8')); } catch (e) { return null; } }
function tulisKlaim(s) { const t = new Date().toISOString(); fs.writeFileSync(klaimPath(OWNER), JSON.stringify({ owner: OWNER, shopId: String(s.id), name: s.name || null, at: t, pakai: t })); }
function hapusKlaim(o = OWNER) { try { fs.unlinkSync(klaimPath(o)); } catch (e) {} }
function findChrome() {
  if (process.env.CHROME_LANE_BIN) return process.env.CHROME_LANE_BIN;
  const c = process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
  ] : process.platform === 'win32' ? [
    path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['LOCALAPPDATA'] || '', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google\\Chrome Beta\\Application\\chrome.exe'),
  ] : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return c.find(p => p && fs.existsSync(p)) || null;
}
const wsPage = (id) => `ws://${HOST}:${PORT}/devtools/page/${id}`;
async function browser() {
  const v = await chromeUp();
  if (!v) throw new Error(`Chrome robot tidak jalan di port ${PORT}. Jalankan: chrome-lane ensure`);
  return CDP({ target: v.webSocketDebuggerUrl });
}
async function lane(id) {
  if (!(await chromeUp())) throw new Error(`Chrome robot tidak jalan di port ${PORT}. Jalankan: chrome-lane ensure`);
  try { return await CDP({ target: wsPage(id) }); }
  catch (e) { throw new Error(`lane ${id}: tab tidak ada (sudah ditutup / Chrome restart?) — ${e.message}`); }
}
async function targets() { try { return await httpJson('/json/list'); } catch (e) { return []; } }
async function evalIn(c, expression, timeoutMs) {
  const r = await withTimeout(c.Runtime.evaluate({ expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs }), timeoutMs + 500, 'js (halaman navigasi di tengah jalan, atau request menggantung)');
  if (r.exceptionDetails) {
    const ex = r.exceptionDetails.exception;
    throw new Error('JS error: ' + (ex && (ex.description || ex.value) || r.exceptionDetails.text));
  }
  return r.result && r.result.value === undefined ? null : r.result.value;
}
// Cegah Chrome me-restore tab lama setelah kill/crash: tandai profil "keluar bersih".
function sanitizePrefs() {
  const pref = path.join(PROFILE, 'Default', 'Preferences');
  if (!fs.existsSync(pref)) return false;
  try {
    const p = JSON.parse(fs.readFileSync(pref, 'utf8'));
    p.profile = p.profile || {}; p.profile.exit_type = 'Normal'; p.profile.exited_cleanly = true;
    p.session = p.session || {}; p.session.restore_on_startup = 5;
    fs.writeFileSync(pref, JSON.stringify(p)); return true;
  } catch (e) { return false; }
}
async function minimize(b, targetId) {
  try {
    const { windowId } = await b.Browser.getWindowForTarget({ targetId });
    await b.Browser.setWindowBounds({ windowId, bounds: { windowState: 'minimized' } });
    return true;
  } catch (e) { return false; }
}

// ---------- origin terjaga: akun aktif ----------
// Probe situs-spesifik sengaja di luar repo (CHROME_LANE_ACCOUNT_PROBE): ekspresi JS async -> {id,name} | null.
const JS_TOKO = (() => { try { return fs.readFileSync(process.env.CHROME_LANE_ACCOUNT_PROBE, 'utf8'); } catch (e) { return 'null'; } })();
async function tokoDi(c) { try { return await evalIn(c, JS_TOKO, 15000); } catch (e) { return null; } }
async function tokoLane(id) {
  const c = await lane(id);
  try { await c.Runtime.enable(); return await tokoDi(c); } finally { await c.close(); }
}
// TOKO_BEDA: toko aktif profil robot bukan toko klaim sesi ini. Tidak ada kode yang dijalankan.
// Pemanggil memutuskan: tunggu sesi lain selesai, atau pindah akun lewat driver-nya.
function tokoBeda(aktif, k) {
  const pemakai = fs.readdirSync(LANES).filter(f => /^toko-.*\.json$/.test(f)).map(f => {
    try { return JSON.parse(fs.readFileSync(path.join(LANES, f), 'utf8')); } catch (e) { return null; }
  }).filter(x => x && x.owner !== OWNER && String(x.shopId) === String(aktif.id))
    .map(x => ({ owner: x.owner, idleDtk: Math.round((Date.now() - Date.parse(x.pakai || x.at)) / 1000) }));
  const e = new Error(`TOKO_BEDA: toko aktif ${aktif.id} (${aktif.name}), klaim sesi ini ${k.shopId}${k.name ? ' (' + k.name + ')' : ''}. ` +
    `Tidak dijalankan. Tunggu giliran atau pindah akun lewat driver.`);
  e.extra = { kode: 'TOKO_BEDA', aktif: String(aktif.id), aktifNama: aktif.name, klaim: String(k.shopId), pemakai };
  return e;
}
function sentuhKlaim() { const k = bacaKlaim(); if (k) { k.pakai = new Date().toISOString(); fs.writeFileSync(klaimPath(OWNER), JSON.stringify(k)); } }
// Bungkus perintah yang menyentuh lane origin terjaga: giliran (host-lock) + verifikasi akun klaim.
// opt.pakaiSC = lane akan/sedang di SC; opt.tanpaCek = navigasi pindah toko (URL ?sig=) → klaim ikut hasilnya.
async function jagaToko(id, opt, fn) {
  if (!opt.pakaiSC) return { hasil: await fn(), toko: undefined };
  // pid pemegang = proses pemanggil tingkat atas (driver mengekspor CHROME_LANE_LOCK_PID=$$), supaya panggilan dari
  // subshell $(...) tetap dikenali sebagai pemegang yang sama (re-entrant), bukan menunggu dirinya sendiri.
  const PID = Number(process.env.CHROME_LANE_LOCK_PID) || process.pid;
  const L = await ambilLock(GUARD_LOCK, SHOP_WAIT, PID);
  const info = {};
  if (L.waited) info.tungguDtk = L.waited;
  try {
    const k = bacaKlaim();
    let terverifikasi = false;
    if (k && !opt.tanpaCek) {
      const t0 = (await targets()).find(x => x.id === id);
      const skr = t0 && isSC(t0.url) ? await tokoLane(id) : null;
      if (skr && skr.id !== k.shopId) throw tokoBeda(skr, k);
      terverifikasi = !!skr;
    }
    const hasil = await fn();
    const t1 = (await targets()).find(x => x.id === id);
    if (t1 && isSC(t1.url)) {
      const now = await tokoLane(id);
      if (now) {
        if (!k || opt.tanpaCek || terverifikasi) {
          // Selama lock dipegang tidak ada sesi lain yang bisa pindah toko → perubahan = pilihan sesi ini sendiri.
          if (!k || k.shopId !== now.id) { tulisKlaim(now); info.klaimBaru = true; } else sentuhKlaim();
        } else if (now.id !== k.shopId) throw tokoBeda(now, k);   // load dari luar SC mendarat di toko sesi lain
        else sentuhKlaim();
        info.shopId = now.id; info.nama = now.name;
      } else info.catatan = 'toko aktif tidak terbaca (belum login / halaman belum siap)';
    }
    return { hasil, toko: info };
  } finally { if (L.baru) lepasLock(GUARD_LOCK, PID); }
}

// ---------- perintah ----------
const commands = {
  async help() {
    out({ ok: true, usage: [
      'chrome-lane [--owner X] <cmd> [args]   (output: satu baris JSON)',
      'ensure                       pastikan Chrome ROBOT (profil terpisah, port CDP) jalan; launch kalau belum',
      'doctor                       diagnosa lengkap: node, chrome, port, profil, memory saver, lanes',
      'new [catatan]                buat tab di window baru (minimized) -> {"id":"<targetId>"}',
      'load <id> <url> [timeout]    navigasi + tunggu load & readyState=complete (default 45s)',
      'js <id> <file.js> [timeout]  jalankan badan fungsi dari file (boleh await); `return` -> {"value":...} (default 60s)',
      'text <id>                    innerText halaman',
      'url <id>                     url/title tab',
      'close <id>                   tutup tab + hapus lock',
      'show <id>                    un-minimize + bawa ke depan (HANYA untuk login manual)',
      'list                         semua lane terdaftar + status tab',
      'gc                           hapus lock yatim & host-lock basi',
      'sweep                        tutup tab yang tidak terdaftar sebagai lane (sisa crash/restore)',
      'lock <nama> [timeout]        host-lock (mis. nama host/API) untuk serialisasi request antar sesi (CHROME_LANE_LOCK_PID=$$ disarankan)',
      'unlock <nama>                lepas host-lock',
      'shop <idAkun>|lepas|status    catat klaim akun origin terjaga OWNER ini',
      'sesi                         buat ID sesi unik (host-waktu-acak) untuk OWNER / QK_SESI',
      'prefs-off                    matikan Memory Saver & Energy Saver di profil robot (Chrome robot harus mati)',
      'quit                         tutup Chrome robot dengan rapi (lock yatim tidak menghalangi)',
      'akhiri <sesi> [--tetap]      PENUTUP SESI: tutup semua lane sesi itu, lepas klaim/lock-nya, quit robot kalau kosong',
      'rapikan [jam] [--tetap|--uji] bersihkan (--uji = laporan saja; lane sesi aktif dilewati) sisa sesi mati: lock yatim, lane & tab asing menganggur > jam (default 5), quit kalau kosong',
    ]});
  },

  async ensure() {
    const v = await chromeUp();
    if (v) { let pid = null; try { pid = Number(fs.readFileSync(path.join(LANES, 'chrome.pid'), 'utf8')); } catch (e) {}
      return out({ ok: true, running: true, launched: false, pid, browser: v.Browser, port: PORT, profile: PROFILE }); }
    // MUTEX LAUNCH: tanpa ini, tiga sesi Cowork yang memanggil `ensure` bersamaan sama-sama
    // melihat chromeUp()==false lalu spawn tiga Chrome di profil & port yang sama. Dua kalah
    // lomba profile-lock, mati diam-diam, dan chrome.pid ditimpa pid yang sudah mati.
    const bootLock = path.join(LANES, 'boot.lock');
    let pemegangBoot = false;
    for (let w = 0; w < 60; w++) {
      try { fs.mkdirSync(bootLock); pemegangBoot = true; break; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let at = 0; try { at = fs.statSync(bootLock).mtimeMs / 1000; } catch (e2) {}
        if (Date.now() / 1000 - at > 90) { try { fs.rmSync(bootLock, { recursive: true, force: true }); } catch (e2) {} continue; }
        const sudahHidup = await chromeUp();
        if (sudahHidup) {
          let pid = null; try { pid = Number(fs.readFileSync(path.join(LANES, 'chrome.pid'), 'utf8')); } catch (e2) {}
          return out({ ok: true, running: true, launched: false, pid, browser: sudahHidup.Browser, port: PORT, profile: PROFILE, menungguSesiLain: true });
        }
        await sleep(1000);
      }
    }
    if (!pemegangBoot) fail(`sesi lain sedang men-launch Chrome robot tapi port ${PORT} tidak kunjung hidup dalam 60s. Coba lagi, atau hapus ${bootLock}.`);
    try {
      const lagi = await chromeUp();   // pemenang lomba mungkin sudah selesai duluan
      if (lagi) { let pid = null; try { pid = Number(fs.readFileSync(path.join(LANES, 'chrome.pid'), 'utf8')); } catch (e) {}
        return out({ ok: true, running: true, launched: false, pid, browser: lagi.Browser, port: PORT, profile: PROFILE }); }
      return await commands._launchChrome();
    }
    finally { try { fs.rmSync(bootLock, { recursive: true, force: true }); } catch (e) {} }
  },

  async _launchChrome() {
    const bin = findChrome();
    if (!bin) fail('Chrome tidak ditemukan. Install Google Chrome, atau set CHROME_LANE_BIN=<path chrome>.', { platform: process.platform });
    fs.mkdirSync(PROFILE, { recursive: true });
    const prefsSanitized = sanitizePrefs();
    const args = [
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--no-first-run', '--no-default-browser-check',
      '--disable-session-crashed-bubble', '--hide-crash-restore-bubble',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,LocalNetworkAccessChecks',
      ...((process.env.CHROME_LANE_EXTRA_ARGS || '').split(/\s+/).filter(Boolean)),
      'about:blank',
    ];
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.on('error', e => fail('gagal launch Chrome: ' + e.message, { bin }));
    child.unref();
    try { fs.writeFileSync(path.join(LANES, 'chrome.pid'), String(child.pid)); } catch (e) {}
    const t0 = Date.now();
    while (Date.now() - t0 < 40000) {
      const ok = await chromeUp();
      if (ok) return out({ ok: true, running: true, launched: true, pid: child.pid, bin, profile: PROFILE, port: PORT, browser: ok.Browser, prefsSanitized, ms: Date.now() - t0 });
      await sleep(400);
    }
    fail(`Chrome sudah di-launch (pid ${child.pid}) tapi port ${PORT} tidak merespons dalam 40s. Kemungkinan: port dipakai proses lain, atau Chrome menolak (cek jendela Chrome yang muncul).`, { bin, profile: PROFILE });
  },

  async doctor() {
    const rep = { ok: true, platform: process.platform, arch: os.arch(), node: process.version, port: PORT, lanesDir: LANES, profile: PROFILE };
    rep.nodeOk = Number(process.version.slice(1).split('.')[0]) >= 18;
    rep.chromeBin = findChrome();
    try { fs.accessSync(LANES, fs.constants.W_OK); rep.lanesWritable = true; } catch (e) { rep.lanesWritable = false; }
    const v = await chromeUp();
    rep.chromeRunning = !!v; if (v) rep.chromeVersion = v.Browser;
    try { rep.chromePid = Number(fs.readFileSync(path.join(LANES, 'chrome.pid'), 'utf8')); } catch (e) { rep.chromePid = null; }
    rep.profileExists = fs.existsSync(PROFILE);
    const pref = path.join(PROFILE, 'Default', 'Preferences');
    rep.memorySaver = 'unknown'; rep.energySaver = 'unknown';
    try {
      const p = JSON.parse(fs.readFileSync(pref, 'utf8'));
      const pt = p.performance_tuning || {};
      rep.memorySaver = pt.high_efficiency_mode && pt.high_efficiency_mode.state === 0 ? 'off' : (pt.high_efficiency_mode ? 'on' : 'default(on)');
      rep.energySaver = pt.battery_saver_mode && pt.battery_saver_mode.state === 0 ? 'off' : (pt.battery_saver_mode ? 'on' : 'default');
    } catch (e) { rep.prefsNote = 'Preferences belum ada — jalankan ensure sekali, lalu quit, lalu prefs-off'; }
    const ts = await targets();
    rep.lanes = fs.readdirSync(LANES).filter(f => f.endsWith('.lock') && !f.startsWith('host-')).map(f => {
      const id = f.slice(0, -5); const l = readLock(id) || {}; const t = ts.find(x => x.id === id);
      return { id, owner: l.owner, created: l.created, alive: !!t, url: t && t.url };
    });
    rep.hostLocks = fs.readdirSync(LANES).filter(f => f.startsWith('host-') && f.endsWith('.lock')).map(f => {
      let o = {}; try { o = JSON.parse(fs.readFileSync(path.join(LANES, f, 'meta.json'), 'utf8')); } catch (e) {}
      return { name: f.replace(/^host-|\.lock$/g, ''), owner: o.owner, pid: o.pid, ageSec: o.at ? Math.round(Date.now() / 1000 - o.at) : null };
    });
    rep.klaimToko = fs.readdirSync(LANES).filter(f => /^toko-.*\.json$/.test(f)).map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(LANES, f), 'utf8')); } catch (e) { return { file: f }; }
    });
    rep.problems = [];
    if (!rep.nodeOk) rep.problems.push('Node < 18');
    if (!rep.chromeBin) rep.problems.push('Chrome tidak ditemukan (set CHROME_LANE_BIN)');
    if (!rep.chromeRunning) rep.problems.push('Chrome robot tidak jalan (chrome-lane ensure)');
    if (!rep.lanesWritable) rep.problems.push('folder lanes tidak bisa ditulis');
    if (rep.memorySaver !== 'off') rep.problems.push('Memory Saver belum off (chrome-lane quit; chrome-lane prefs-off; chrome-lane ensure)');
    rep.ok = rep.problems.length === 0;
    out(rep);
  },

  async new(note) {
    needOwner();
    const b = await browser();
    try {
      const { targetId } = await b.Target.createTarget({ url: 'about:blank', newWindow: true, background: true });
      const minimized = await minimize(b, targetId);
      const lock = { owner: OWNER, created: new Date().toISOString(), note: note || '', pid: process.pid };
      fs.writeFileSync(lockPath(targetId), JSON.stringify(lock));
      out({ ok: true, id: targetId, owner: OWNER, minimized });
    } finally { await b.close(); }
  },

  async load(id, url, timeout) {
    needOwner(); if (!id || !url) fail('pakai: load <id> <url> [timeout]'); checkOwner(id); sentuhLane(id);
    const tmo = Number(timeout || 45) * 1000;
    const tNow = (await targets()).find(x => x.id === id);
    const pakaiSC = isSC(url) || !!(tNow && isSC(tNow.url));
    const { hasil, toko } = await jagaToko(id, { pakaiSC, tanpaCek: /[?&]sig=/.test(url) }, async () => {
      const t0 = Date.now();
      const c = await lane(id);
      try {
        await c.Page.enable(); await c.Runtime.enable();
        const loaded = new Promise(r => c.Page.loadEventFired(() => r()));
        const nav = await c.Page.navigate({ url });
        if (nav.errorText) throw new Error('navigasi gagal: ' + nav.errorText + ' ' + url);
        await withTimeout(loaded, tmo, 'load ' + url);
        let rs = '';
        while (Date.now() - t0 < tmo) {
          try { rs = await evalIn(c, 'document.readyState', 5000); } catch (e) {}
          if (rs === 'complete') break;
          await sleep(250);
        }
        if (rs !== 'complete') throw new Error('readyState tidak complete dalam ' + tmo / 1000 + 's');
        const finalUrl = await evalIn(c, 'location.href', 5000);
        const title = await evalIn(c, 'document.title', 5000);
        return { url: finalUrl, title, ms: Date.now() - t0 };
      } finally { await c.close(); }
    });
    out(Object.assign({ ok: true }, hasil, toko ? { toko } : {}));
  },

  async js(id, file, timeout) {
    needOwner(); if (!id || !file) fail('pakai: js <id> <file.js> [timeout]'); checkOwner(id); sentuhLane(id);
    if (!fs.existsSync(file)) fail('file JS tidak ada: ' + path.resolve(file));
    const code = fs.readFileSync(file, 'utf8');
    const tmo = Number(timeout || 60) * 1000, t0 = Date.now();
    const tNow = (await targets()).find(x => x.id === id);
    const pakaiSC = !!(tNow && isSC(tNow.url));
    const { hasil, toko } = await jagaToko(id, { pakaiSC }, async () => {
      const c = await lane(id);
      try {
        await c.Runtime.enable();
        // Guard per-situs (js/guard/*-guard.js, mis. header + batas laju API). Idempoten & no-op di situs lain.
      const gdir = path.join(__dirname, 'js', 'guard'); let guard = '';
      try { for (const g of fs.readdirSync(gdir).filter(f => f.endsWith('-guard.js')).sort()) guard += fs.readFileSync(path.join(gdir, g), 'utf8') + '\n'; } catch (e) {}
      const expr = guard + '(async()=>{\n' + code + '\n})()';
        try { return await evalIn(c, expr, tmo); }
        catch (e) {
          // JS yang timeout TETAP berjalan di halaman. Di origin terjaga itu berbahaya: begitu lock dilepas,
          // sesi lain bisa pindah toko sementara JS ini masih menembak API. Hentikan dengan reload halaman.
          if (pakaiSC && /timeout/i.test(e.message)) {
            try { await c.Page.enable(); await c.Page.reload({ ignoreCache: false }); } catch (e2) {}
            e.message += ' — halaman origin terjaga di-reload untuk menghentikan JS yang masih jalan (multi-sesi)';
          }
          throw e;
        }
      } finally { await c.close(); }
    });
    out(Object.assign({ ok: true, value: hasil, ms: Date.now() - t0 }, toko ? { toko } : {}));
  },

  async text(id) {
    needOwner(); if (!id) fail('pakai: text <id>'); checkOwner(id); sentuhLane(id);
    const tNow = (await targets()).find(x => x.id === id);
    const { hasil, toko } = await jagaToko(id, { pakaiSC: !!(tNow && isSC(tNow.url)) }, async () => {
      const c = await lane(id);
      try { await c.Runtime.enable(); return await evalIn(c, 'document.body?document.body.innerText.slice(0,200000):""', 15000); }
      finally { await c.close(); }
    });
    out(Object.assign({ ok: true, text: hasil }, toko ? { toko } : {}));
  },

  async shop(target) {
    // Hanya MENCATAT klaim. Pindah akun dilakukan driver di atas chrome-lane,
    // di lane sesi itu sendiri, sambil memegang host-lock giliran.
    needOwner();
    if (!target) fail('pakai: shop <id akun> | shop lepas | shop status');
    if (target === 'lepas') { hapusKlaim(); return out({ ok: true, klaim: null }); }
    if (target === 'status') return out({ ok: true, klaim: bacaKlaim(), pemegangGiliran: (hostLockMeta(GUARD_LOCK) || {}).owner || null });
    if (!/^\d+$/.test(String(target))) fail('shop butuh id akun (angka).');
    tulisKlaim({ id: target, name: null });
    out({ ok: true, klaim: bacaKlaim() });
  },

  async sesi() {
    // ID sesi unik untuk dipakai sebagai bagian OWNER / QK_SESI (host + waktu + acak)
    const host = os.hostname().toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9-]/g, '').slice(0, 20) || 'mesin';
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const t = `${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    out({ ok: true, sesi: `${host}-${t}-${Math.random().toString(36).slice(2, 6)}` });
  },

  async url(id) {
    needOwner(); if (!id) fail('pakai: url <id>'); const l = checkOwner(id);
    const t = (await targets()).find(x => x.id === id);
    if (!t) fail(`lane ${id}: tab tidak ada (sudah ditutup / Chrome restart?)`);
    out({ ok: true, url: t.url, title: t.title, owner: l.owner, created: l.created });
  },

  async close(id) {
    needOwner(); if (!id) fail('pakai: close <id>'); checkOwner(id);
    let closed = false;
    try { const b = await browser(); try { await b.Target.closeTarget({ targetId: id }); closed = true; } finally { await b.close(); } } catch (e) {}
    try { fs.unlinkSync(lockPath(id)); } catch (e) {}
    if (!ownerMasihHidup(OWNER)) hapusKlaim();           // lane terakhir sesi ini ditutup → klaim toko ikut dilepas
    out({ ok: true, closed: id, tabClosed: closed });
  },

  async show(id) {
    needOwner(); if (!id) fail('pakai: show <id>'); checkOwner(id); sentuhLane(id);
    const b = await browser();
    try {
      const { windowId } = await b.Browser.getWindowForTarget({ targetId: id });
      await b.Browser.setWindowBounds({ windowId, bounds: { windowState: 'normal' } });
    } catch (e) {} finally { await b.close(); }
    const c = await lane(id);
    try { await c.Page.bringToFront(); } catch (e) {} finally { await c.close(); }
    out({ ok: true, shown: id, note: 'setelah login manual, jangan tutup window ini dari mouse — pakai chrome-lane close' });
  },

  async list() {
    const ts = await targets();
    const lanes = fs.readdirSync(LANES).filter(f => f.endsWith('.lock') && !f.startsWith('host-')).map(f => {
      const id = f.slice(0, -5); const l = readLock(id) || {}; const t = ts.find(x => x.id === id);
      return { id, owner: l.owner, created: l.created, note: l.note, alive: !!t, url: t && t.url, title: t && t.title };
    });
    const unregistered = ts.filter(t => t.type === 'page' && !lanes.find(l => l.id === t.id)).map(t => ({ id: t.id, url: t.url }));
    out({ ok: true, chromeRunning: ts.length > 0, lanes, unregistered });
  },

  async gc() {
    const ts = await targets(); const up = ts.length > 0; let removed = 0;
    for (const f of fs.readdirSync(LANES)) {
      const p = path.join(LANES, f);
      if (f.startsWith('host-') && f.endsWith('.lock')) {
        const name = f.slice(5, -5);
        // Sama seperti ambilLock(): pemegang mati (pid) → basi; selain itu hanya kalau lewat LOCK_STALE & lane habis.
        if (lockBasi(name, hostLockMeta(name))) { fs.rmSync(p, { recursive: true, force: true }); removed++; }
      } else if (f.startsWith('host-') && f.includes('.lock.tmp-')) {
        let at = 0; try { at = fs.statSync(p).mtimeMs / 1000; } catch (e) {}
        if (Date.now() / 1000 - at > 60) { fs.rmSync(p, { recursive: true, force: true }); removed++; }  // sisa tulis-atomic
      } else if (/^toko-.*\.json$/.test(f)) {
        let k = null; try { k = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {}
        if (!k || !ownerMasihHidup(k.owner)) { fs.unlinkSync(p); removed++; }                          // klaim sesi yang sudah bubar
      } else if (f.endsWith('.lock') && up) {
        const id = f.slice(0, -5);
        if (!ts.find(x => x.id === id)) { fs.unlinkSync(p); removed++; }
      }
    }
    out({ ok: true, removed, note: up ? undefined : 'Chrome robot tidak jalan: lock lane tidak disentuh (tidak bisa dipastikan hilang)' });
  },

  async sweep() {
    // Tutup semua tab yang TIDAK terdaftar sebagai lane (sisa crash/restore), sisakan satu about:blank sebagai penjaga.
    if (jagaTab()) return out({ ok: true, closed: 0, dilewati: 'jaga-tab aktif: tab robot ini hanya dibersihkan user', jagaTab: true });
    const ts = (await targets()).filter(t => t.type === 'page');
    const reg = () => new Set(laneLocks().map(x => x.id));
    const b = await browser(); let closed = 0, dilewati = 0;
    try {
      const { targetId: keeper } = await b.Target.createTarget({ url: 'about:blank', newWindow: false });
      for (const t of ts) {
        if (t.id === keeper) continue;
        // Baca ulang registry tepat sebelum menutup: lane yang dibuat sesi lain beberapa
        // milidetik lalu mungkin baru saja menulis lock-nya.
        if (reg().has(t.id)) continue;
        // Lane yang SEDANG dibuat sesi lain masih di about:blank dan lock-nya belum ditulis.
        // Sisa crash/restore hampir selalu punya URL sungguhan, jadi about:blank dilindungi.
        if (!t.url || t.url === 'about:blank') { dilewati++; continue; }
        try { await b.Target.closeTarget({ targetId: t.id }); closed++; } catch (e) {}
      }
      await minimize(b, keeper);
    } finally { await b.close(); }
    out({ ok: true, closed, kept: reg().size, dilewatiAboutBlank: dilewati });
  },

  async lock(name, timeout) {
    needOwner(); if (!name) fail('pakai: lock <nama> [timeout]');
    // Rebut HANYA kalau pemegangnya mati (CHROME_LANE_LOCK_PID) atau lewat LOCK_STALE *dan* tidak punya lane lagi.
    // Burst panjang (>1 jam) yang lanenya masih hidup tidak boleh diserobot (dulu: dua sesi menembak situs yang sama -> anti-bot).
    const r = await ambilLock(name, Number(timeout || 120), Number(process.env.CHROME_LANE_LOCK_PID) || null);
    out({ ok: true, lock: name, slot: r.nama, waited: r.waited, reentrant: !r.baru });
  },

  async unlock(name) {
    needOwner(); if (!name) fail('pakai: unlock <nama>');
    const pid = Number(process.env.CHROME_LANE_LOCK_PID) || null;
    if (lepasLock(name, pid)) return out({ ok: true, unlocked: name });
    const lain = slotNames(name).map(nm => hostLockMeta(nm)).filter(m => m && m.owner && m.owner !== OWNER);
    if (lain.length && slotNames(name).length === 1) fail(`lock ${name} milik '${lain[0].owner}'`);
    out({ ok: true, unlocked: name, catatan: 'tidak ada slot milik pemanggil ini' });
  },

  async 'prefs-off'() {
    if (await chromeUp()) fail('Chrome robot masih jalan. Jalankan `chrome-lane quit` dulu, baru prefs-off.');
    const pref = path.join(PROFILE, 'Default', 'Preferences');
    if (!fs.existsSync(pref)) fail('Preferences belum ada: jalankan `chrome-lane ensure` sekali, lalu `quit`, lalu ulangi.');
    const p = JSON.parse(fs.readFileSync(pref, 'utf8'));
    p.performance_tuning = p.performance_tuning || {};
    p.performance_tuning.high_efficiency_mode = Object.assign({}, p.performance_tuning.high_efficiency_mode, { state: 0 });
    p.performance_tuning.battery_saver_mode = Object.assign({}, p.performance_tuning.battery_saver_mode, { state: 0 });
    p.performance_tuning.discard_ring_treatment = { enabled: false };
    fs.copyFileSync(pref, pref + '.bak');
    fs.writeFileSync(pref, JSON.stringify(p));
    out({ ok: true, memorySaver: 'off', energySaver: 'off', backup: pref + '.bak' });
  },

  async akhiri(sesi, opsi) {
    // PENUTUP SESI (patch 5 Okt 2026): tutup SEMUA lane yang owner-nya memuat ID sesi ini (qk-sc-S, qk-bs-S,
    // <skill>-S, …), lepas klaim toko & host-lock milik sesi ini, lalu quit Chrome robot di port ini kalau sudah kosong.
    // Aman dipanggil berkali-kali & saat robot mati. `--tetap` = jangan quit robot.
    if (!sesi || String(sesi).length < 8) fail('pakai: akhiri <ID sesi (≥8 karakter, dari `chrome-lane sesi`)> [--tetap]');
    const kena = (o) => !!o && String(o).includes(sesi);
    const up = await chromeUp(); let b = null; if (up) { try { b = await browser(); } catch (e) {} }
    const ditutup = [];
    try { for (const x of laneLocks()) if (kena(x.lock.owner)) { await tutupLane(b, x.id); ditutup.push(x.id); } }
    finally { if (b) try { await b.close(); } catch (e) {} }
    let klaim = 0, kunci = 0;
    for (const f of fs.readdirSync(LANES)) {
      const p = path.join(LANES, f);
      if (/^toko-.*\.json$/.test(f)) { let k = null; try { k = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {}
        if (k && kena(k.owner)) { try { fs.unlinkSync(p); klaim++; } catch (e) {} } }
      else if (f.startsWith('host-') && f.endsWith('.lock')) { const m = hostLockMeta(f.slice(5, -5));
        if (m && kena(m.owner)) { fs.rmSync(p, { recursive: true, force: true }); kunci++; } }
    }
    const robot = opsi === '--tetap' ? { quit: false, alasan: '--tetap' } : (up ? await quitKalauKosong() : { quit: false, alasan: 'robot sudah mati' });
    out({ ok: true, port: PORT, sesi, laneDitutup: ditutup.length, klaimDilepas: klaim, hostLockDilepas: kunci, robot });
  },

  async rapikan(jam, opsi) {
    if (jam === '--tetap' || jam === '--uji') { opsi = jam; jam = undefined; }
    const UJI = opsi === '--uji'; if (UJI) opsi = '--tetap';
    // PEMBERSIH OTOMATIS (patch 5 Okt 2026) — jalankan di AWAL & AKHIR tiap sesi. Membereskan sisa sesi yang mati/lupa close:
    //  - robot mati → semua lock lane = yatim, dihapus
    //  - lock lane tanpa tab → dihapus; lane menganggur > <jam> (default 5, env CHROME_LANE_IDLE_TUTUP dtk) → ditutup
    //  - tab "asing" (bukan lane, bukan about:blank/chrome*/ekstensi — biasanya tab CIC) yang URL-nya tidak berubah
    //    selama > <jam> → ditutup (dilacak di tab-asing.json, karena umur tab tidak bisa dibaca dari CDP)
    //  - klaim toko & host-lock sesi yang sudah bubar → dihapus
    //  - lalu quit robot kalau kosong (tidak ada lane hidup, host-lock aktif, atau tab asing yang masih baru). `--tetap` = jangan quit.
    const idle = jam !== undefined && jam !== '' && !isNaN(Number(jam)) ? Number(jam) * 3600 : Number(process.env.CHROME_LANE_IDLE_TUTUP || 18000);
    const up = await chromeUp(); const ts = up ? await targets() : [];
    const rep = { ok: true, port: PORT, robotHidup: !!up, idleDtk: idle, lockYatim: 0, laneIdleDitutup: [], tabAsingDitutup: 0, klaimBasi: 0, hostLockBasi: 0 };
    let b = null; if (up) { try { b = await browser(); } catch (e) {} }
    try {
      const ids = new Set(ts.map(t => t.id));
      for (const x of laneLocks()) {
        if (!up || !ids.has(x.id)) { if (!UJI) { try { fs.unlinkSync(lockPath(x.id)); } catch (e) {} } rep.lockYatim++; continue; }
        if (idleLaneDtk(x.lock) <= idle) continue;
        const aktif = alasanAktif(x.lock.owner, idle);
        if (aktif) { (rep.laneDilewati = rep.laneDilewati || []).push({ owner: x.lock.owner, idleMnt: Math.round(idleLaneDtk(x.lock) / 60), alasan: aktif }); continue; }
        if (!UJI) await tutupLane(b, x.id); rep.laneIdleDitutup.push({ owner: x.lock.owner, idleMnt: Math.round(idleLaneDtk(x.lock) / 60) });
      }
      const fa = path.join(LANES, 'tab-asing.json'); let lama = {}; try { lama = JSON.parse(fs.readFileSync(fa, 'utf8')); } catch (e) {}
      const baru = {}; const lane = new Set(laneLocks().map(x => x.id));
      for (const t of ts.filter(t => t.type === 'page' && !lane.has(t.id))) {
        if (!t.url || /^(about:blank|chrome:|chrome-extension:|chrome-untrusted:|devtools:)/.test(t.url)) continue;
        const l = lama[t.id];
        const first = l && l.url === t.url ? l.first : Date.now();
        if (!UJI && !jagaTab() && Date.now() - first > idle * 1000 && b) { try { await b.Target.closeTarget({ targetId: t.id }); rep.tabAsingDitutup++; continue; } catch (e) {} }
        baru[t.id] = { url: t.url, first };
      }
      try { fs.writeFileSync(fa, JSON.stringify(baru)); } catch (e) {}
      rep.tabAsingTersisa = Object.keys(baru).length; if (jagaTab()) rep.jagaTab = true;
    } finally { if (b) try { await b.close(); } catch (e) {} }
    for (const f of fs.readdirSync(LANES)) {
      const p = path.join(LANES, f);
      if (/^toko-.*\.json$/.test(f)) { let k = null; try { k = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {}
        if (!k || !ownerMasihHidup(k.owner)) { try { fs.unlinkSync(p); rep.klaimBasi++; } catch (e) {} } }
      else if (f.startsWith('host-') && f.endsWith('.lock')) { const n = f.slice(5, -5);
        if (lockBasi(n, hostLockMeta(n))) { fs.rmSync(p, { recursive: true, force: true }); rep.hostLockBasi++; } }
    }
    if (up && opsi !== '--tetap') {
      rep.robot = rep.tabAsingTersisa ? { quit: false, alasan: `${rep.tabAsingTersisa} tab asing (mungkin tab CIC sesi lain) masih baru` } : await quitKalauKosong();
    }
    out(rep);
  },

  async quit(force) {
    // Chrome robot dipakai bersama semua sesi Cowork. Quit oleh satu sesi mematikan lane
    // sesi lain di tengah kerja — jadi tolak kalau masih ada lane HIDUP milik owner lain.
    // Lock yatim (tab sudah tidak ada) tidak lagi menghalangi quit (patch 5 Okt 2026).
    const lain = laneHidup(await targets()).map(x => x.lock).filter(l => l.owner && l.owner !== OWNER);
    if (lain.length && force !== '--force') {
      const pemilik = [...new Set(lain.map(l => l.owner))];
      fail(`masih ada ${lain.length} lane milik sesi lain (${pemilik.join(', ')}) — quit akan mematikan lane mereka. ` +
        `Tunggu sampai mereka 'close', atau jalankan 'chrome-lane quit --force' kalau memang disengaja.`);
    }
    const v = await chromeUp();
    if (!v) return out({ ok: true, wasRunning: false });
    const b = await browser();
    try { await b.Browser.close(); } catch (e) {} finally { try { await b.close(); } catch (e) {} }
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) { if (!(await chromeUp())) return out({ ok: true, wasRunning: true, ms: Date.now() - t0 }); await sleep(300); }
    fail('Chrome robot tidak mau tutup dalam 10s — tutup manual.');
  },
};

(async () => {
  const fn = commands[cmd];
  if (!fn) fail(`cmd tidak dikenal: ${cmd} (lihat: chrome-lane help)`);
  try { await fn(...pos); process.exit(0); }
  catch (e) { fail(e, e && e.extra); }
})();
