#!/usr/bin/env python3
"""antre.py — kunci antrean BERNAMA, lintas OS (macOS & Windows), untuk langkah yang tidak boleh jalan bersamaan
di SATU mesin oleh dua sesi Cowork (mis. folder data/ bersama, Sheet output, keranjang belanja).

CLI:
  python3 antre.py jalan <nama> [--tunggu DTK] [--label TEKS] -- <perintah> [arg ...]   jalankan perintah di dalam kunci
  python3 antre.py status [<nama>]                                                       siapa memegang kunci (JSON)
  python3 antre.py pegang <nama> [--label TEKS] [--maks DTK] [--tunggu DTK]             pegang lintas beberapa panggilan tool
                         (jalur UI); kunci atas nama proses penjaga yang tidur --maks dtk (default 600, maks 3600) -> lepas sendiri
  python3 antre.py lepas <nama> [--pid PID]                                              lepas kunci `pegang` milik QK_SESI ini
                         (atau PID itu); kunci sesi lain ditolak (exit 3). 26 Okt 2026: dipakai untuk antrean 'clipboard'.
Python:
  import antre; antre.tahan('laporan-harian', 'run_out')     pegang sampai proses keluar
  with antre.kunci('laporan-harian', 'label'): ...                pegang selama blok

- Kunci = file js/qk/.antre-<nama>.lock {pid, host, label, sesi, mulai}. Sesi lain MENUNGGU (bukan menimpa),
  pesan tunggu ke stderr, lalu lanjut sendiri. Lewat --tunggu (default 1800 dtk) -> keluar 75 "ANTRE-TIMEOUT".
- Pemegang mati / kunci > 3 jam = basi -> dibuang otomatis.
- Proses anak mewarisi env ANTRE_<NAMA>=<pid> sehingga skrip bertingkat (run.sh -> run-sc.sh) tidak menunggu induknya.
- hidup(pid) AMAN di Windows: di sana os.kill(pid, 0) = kirim Ctrl+C / TerminateProcess, jadi dipakai OpenProcess.
"""
import atexit, contextlib, json, os, re, shutil, signal, socket, subprocess, sys, time

D = os.path.dirname(os.path.abspath(__file__))
BASI_DTK = 3 * 3600


def hidup(pid):
    """True bila proses pid masih hidup di mesin ini."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL('kernel32', use_last_error=True)
        k.OpenProcess.restype = wintypes.HANDLE
        k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return ctypes.get_last_error() == 5  # ACCESS_DENIED: proses ada, milik user lain
        try:
            kode = wintypes.DWORD()
            return bool(k.GetExitCodeProcess(h, ctypes.byref(kode))) and kode.value == 259  # STILL_ACTIVE
        finally:
            k.CloseHandle(h)
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _env(nama):
    return 'ANTRE_' + re.sub(r'[^A-Z0-9]', '_', nama.upper())


def _file(nama):
    return os.path.join(D, '.antre-%s.lock' % re.sub(r'[^\w.-]', '_', nama))


def baca(nama):
    try:
        with open(_file(nama), encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _basi(o):
    return not o or not hidup(o.get('pid')) or time.time() - float(o.get('t', 0)) > BASI_DTK


def ambil(nama, label='', tunggu=1800, pid=None):
    """Ambil kunci (menunggu bila dipegang sesi lain). True bila diambil, False bila sudah dipegang induk."""
    induk = os.environ.get(_env(nama))
    if induk and hidup(induk):
        return False
    pid = pid or os.getpid()
    isi = json.dumps({'pid': pid, 'host': socket.gethostname(), 'label': label, 'sesi': os.environ.get('QK_SESI', ''),
                      'mulai': time.strftime('%Y-%m-%d %H:%M:%S'), 't': time.time()})
    t0, terakhir = time.time(), 0
    while True:
        try:
            fd = os.open(_file(nama), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, isi.encode('utf-8'))
            os.close(fd)
            os.environ[_env(nama)] = str(pid)
            if terakhir:
                print('antre %s: giliran didapat setelah %d dtk' % (nama, time.time() - t0), file=sys.stderr, flush=True)
            return True
        except FileExistsError:
            o = baca(nama)
            if o is None:
                try:
                    baru = time.time() - os.path.getmtime(_file(nama)) < 5
                except OSError:
                    continue  # sudah dilepas di antara dua pemeriksaan -> coba ambil lagi
                if baru:
                    time.sleep(0.5)  # file baru dibuat pemegang lain, isinya belum tertulis
                    continue
            if _basi(o):
                with contextlib.suppress(OSError):
                    os.remove(_file(nama))
                continue
            if time.time() - terakhir >= 60:
                print('antre %s: MENUNGGU — dipegang %s (sesi %s, pid %s, sejak %s)'
                      % (nama, o.get('label'), o.get('sesi') or '-', o.get('pid'), o.get('mulai')), file=sys.stderr, flush=True)
                terakhir = time.time()
            if time.time() - t0 > tunggu:
                print('ANTRE-TIMEOUT %s: masih dipegang %s' % (nama, json.dumps(o, ensure_ascii=False)), file=sys.stderr, flush=True)
                raise SystemExit(75)
            time.sleep(5)


def lepas(nama, pid=None):
    o = baca(nama)
    if o and int(o.get('pid', -1)) == int(pid or os.getpid()):
        with contextlib.suppress(OSError):
            os.remove(_file(nama))
    if os.environ.get(_env(nama)) == str(pid or os.getpid()):
        os.environ.pop(_env(nama), None)


def tahan(nama, label='', tunggu=1800):
    """Pegang kunci sampai proses ini keluar (atexit + SIGTERM)."""
    if ambil(nama, label, tunggu):
        atexit.register(lepas, nama)
        if os.name != 'nt':
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))


@contextlib.contextmanager
def kunci(nama, label='', tunggu=1800):
    milik = ambil(nama, label, tunggu)
    try:
        yield
    finally:
        if milik:
            lepas(nama)


def _perintah(argv):
    exe = shutil.which(argv[0]) or argv[0]
    if os.name == 'nt' and exe.lower().endswith(('.cmd', '.bat')):
        return ['cmd', '/c', exe] + argv[1:]
    return [exe] + argv[1:]


def jalan(nama, argv, label='', tunggu=1800):
    milik = ambil(nama, label or ' '.join(argv)[:80], tunggu)
    anak = None

    def henti(sig, _):
        if anak and anak.poll() is None:
            anak.send_signal(sig)
    if os.name != 'nt':
        signal.signal(signal.SIGTERM, henti)
        signal.signal(signal.SIGINT, henti)
    try:
        anak = subprocess.Popen(_perintah(argv))
        return anak.wait()
    finally:
        if milik:
            lepas(nama)


def pegang(nama, label='', tunggu=1800, maks=600):
    """Pegang kunci lintas beberapa panggilan tool (jalur UI: tulis clipboard -> tempel -> verifikasi).
    Kunci dipegang atas nama proses penjaga yang tidur `maks` detik; penjaga mati/habis -> kunci basi, lepas sendiri."""
    maks = max(30, min(int(maks), 3600))
    kw = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL}
    if os.name == 'nt':
        kw['creationflags'] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    else:
        kw['start_new_session'] = True
    jaga = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(%d)' % maks], **kw)
    try:
        milik = ambil(nama, label, tunggu, pid=jaga.pid)
    except BaseException:
        _bunuh(jaga.pid)
        raise
    if not milik:  # induk proses ini sudah memegang kunci yang sama
        _bunuh(jaga.pid)
        return {'ok': True, 'nama': nama, 'induk': True}
    return {'ok': True, 'nama': nama, 'pid': jaga.pid, 'maks': maks, 'sesi': os.environ.get('QK_SESI', '')}


def _bunuh(pid):
    with contextlib.suppress(Exception):
        if os.name == 'nt':
            subprocess.run(['taskkill', '/PID', str(pid), '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            os.kill(int(pid), signal.SIGTERM)


def lepas_pegang(nama, pid=None):
    """Lepas kunci dari `pegang`: milik pid itu, atau (tanpa pid) milik QK_SESI ini. Kunci sesi lain tidak disentuh."""
    o = baca(nama)
    if not o:
        return {'ok': True, 'nama': nama, 'catatan': 'tidak ada kunci'}
    sesi = os.environ.get('QK_SESI', '')
    if (pid and int(o.get('pid', -1)) != int(pid)) or (not pid and (not sesi or o.get('sesi') != sesi)):
        return {'ok': False, 'nama': nama, 'error': 'kunci milik pemegang lain, tidak dilepas', 'pemegang': o}
    _bunuh(o.get('pid'))
    lepas(nama, o.get('pid'))
    return {'ok': True, 'nama': nama, 'dilepas': o.get('pid')}


def main(a):
    if a and a[0] in ('pegang', 'lepas') and len(a) >= 2:
        o = {'--tunggu': '1800', '--label': '', '--maks': '600', '--pid': ''}
        for j in range(2, len(a) - 1, 2):
            o[a[j]] = a[j + 1]
        r = pegang(a[1], o['--label'], float(o['--tunggu']), o['--maks']) if a[0] == 'pegang' \
            else lepas_pegang(a[1], o['--pid'] or None)
        print(json.dumps(r, ensure_ascii=False))
        return 0 if r.get('ok') else 3
    if len(a) >= 2 and a[0] == 'jalan' and '--' in a:
        i = a.index('--')
        opt, argv = a[2:i], a[i + 1:]
        o = {'--tunggu': '1800', '--label': ''}
        for j in range(0, len(opt) - 1, 2):
            o[opt[j]] = opt[j + 1]
        if not argv:
            raise SystemExit('antre: perintah kosong')
        return jalan(a[1], argv, o['--label'], float(o['--tunggu']))
    if a and a[0] == 'status':
        nama = a[1:] or sorted(f[7:-5] for f in os.listdir(D) if f.startswith('.antre-') and f.endswith('.lock'))
        print(json.dumps({n: (lambda o: o and dict(o, hidup=not _basi(o)))(baca(n)) for n in nama}, ensure_ascii=False))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
