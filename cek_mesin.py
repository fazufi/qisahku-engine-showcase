#!/usr/bin/env python3
"""cek_mesin.py — status mesin aktif dalam SATU perintah (macOS & Windows). Read-only.
Pakai di awal sesi Cowork (skill:
    python3 ~/chrome-lane/cek_mesin.py            # ringkas JSON
    python3 ~/chrome-lane/cek_mesin.py --ensure   # + hidupkan Chrome robot jalur 1 kalau mati
Keluaran: host, OS, jalur Chrome robot (port CDP hidup/mati, versi), ekstensi Claude in Chrome
berjalan di robot atau tidak, jumlah tab, status repo engine, autostart terpasang.
"""
import json, os, platform, re, socket, subprocess, sys, time, urllib.request

HOME = os.path.expanduser("~")
LANE = os.path.join(HOME, "chrome-lane")
GIT_IDENT = os.environ.get("CEK_GIT_IDENT", "")  # mis. "nama <email>"; kosong = cek dilewati
EXT_CIC = "fcoeoabgfenejglbffodgkkbkcdhcgfn"  # ID ekstensi Claude in Chrome


def get(url, t=2):
    try:
        with urllib.request.urlopen(url, timeout=t) as r:
            return json.loads(r.read().decode())
    except Exception:
        return None


def jalur_list():
    slots = os.path.join(HOME, ".chrome-lanes", "jalur", "slots")
    js = [1]
    try:
        js += [int(x) for x in open(slots).read().split() if x.strip().isdigit()]
    except Exception:
        pass
    return sorted(set(js))


def cek_jalur(n):
    port = 9221 + n
    v = get(f"http://127.0.0.1:{port}/json/version")
    if not v:
        return {"jalur": n, "port": port, "hidup": False}
    tabs = get(f"http://127.0.0.1:{port}/json/list") or []
    ext = any(EXT_CIC in (t.get("url") or "") for t in tabs)
    return {"jalur": n, "port": port, "hidup": True, "versi": v.get("Browser"),
            "tab": sum(1 for t in tabs if t.get("type") == "page"),
            "ekstensiCIC": ext}


def sh(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=20).stdout.strip()
    except Exception:
        return ""


def ensure():
    exe = "chrome-lane.cmd" if os.name == "nt" else "chrome-lane"
    out = sh([exe, "ensure"]) or sh(["node", os.path.join(LANE, "chrome-lane.js"), "ensure"])
    time.sleep(8)  # beri waktu ekstensi CIC tersambung
    return out[:200]


AUTOSTART_KURANG = []


def autostart():
    if sys.platform == "darwin":
        # 27 Okt 2026: plist wajib memuat rapikan (auto-rapikan jalur 1 idle >1 jam); plist lama -> False -> pasang ulang
        p = os.path.join(HOME, "Library/LaunchAgents/com.example.chrome-robot.plist")
        return os.path.exists(p) and "rapikan" in open(p, encoding="utf-8").read()
    if os.name == "nt":
        # 27 Okt 2026: dua task wajib - ensure (LaneChromeRobot) + rapikan jalur 1 idle >1 jam (LaneChromeRobotRapikan)
        kurang = [n for n in ("LaneChromeRobot", "LaneChromeRobotRapikan") if n.lower() not in sh(["schtasks", "/Query", "/TN", n]).lower()]
        AUTOSTART_KURANG[:] = kurang  # 23 Nov 2026: sebut task yang hilang (task Rapikan pernah hilang -> lane basi menumpuk)
        return not kurang
    return None


def ekstensi_dc():
    """Ekstensi Desktop Commander (DXT) terpasang di Claude desktop mesin ini? Syarat mencopot PLUGIN Desktop Commander
    dari akun (plugin se-akun; mesin tanpa ekstensi akan kehilangan DC). None = lokasi tidak dikenal."""
    if sys.platform == "darwin":
        base = os.path.join(HOME, "Library", "Application Support", "Claude", "Claude Extensions")
    elif os.name == "nt":
        base = os.path.join(os.environ.get("APPDATA", os.path.join(HOME, "AppData", "Roaming")), "Claude", "Claude Extensions")
    else:
        return None
    try:
        return any("desktopcommander" in n.lower().replace("-", "") for n in os.listdir(base))
    except OSError:
        return False


def antre_aktif():
    """Kunci antrean (js/qk/antre.py) yang sedang dipegang sesi lain di mesin ini: {nama: 'label · sesi · sejak'}."""
    try:
        sys.path.insert(0, os.path.join(LANE, "js", "qk"))
        import antre
        out = {}
        for f in os.listdir(antre.D):
            if f.startswith(".antre-") and f.endswith(".lock"):
                o = antre.baca(f[7:-5])
                if o and not antre._basi(o):
                    out[f[7:-5]] = "%s · %s · sejak %s" % (o.get("label"), o.get("sesi") or "-", o.get("mulai"))
        return out
    except Exception as e:
        return {"error": str(e)[:80]}


def dirujuk_belum_ada():
    """File kode BARU (untracked) yang namanya dirujuk kode di repo -> mesin lain akan rusak tanpa file itu.
    Pengecualian: path dengan segmen berawalan '_' / '.' (scratch, cadangan, data run), nama < 8 huruf (terlalu generik),
    dan nama yang sama dengan file tracked (salinan/cadangan). Satu `git grep -F -f` saja (cepat)."""
    import tempfile
    tracked = sh(["git", "-C", LANE, "ls-files"]).splitlines()
    nama_tracked = {os.path.basename(p) for p in tracked}
    kand = {}
    for p in sh(["git", "-C", LANE, "ls-files", "--others", "--exclude-standard"]).splitlines():
        b = os.path.basename(p)
        if (p.endswith((".js", ".py", ".sh", ".cmd", ".mjs")) and len(b) >= 8 and b not in nama_tracked
                and not any(s.startswith(("_", ".")) for s in p.split("/"))):
            kand.setdefault(b, []).append(p)
    if not kand:
        return []
    with tempfile.NamedTemporaryFile("w", suffix=".pola", delete=False, encoding="utf-8") as f:
        f.write("\n".join(kand))
    try:
        baris = sh(["git", "-C", LANE, "grep", "-I", "-F", "-f", f.name]).splitlines()
    finally:
        os.remove(f.name)
    # 28 Nov 2026: cocokkan nama UTUH (bukan substring: 's-lib.js' di 'bs-lib.js') dan sadar folder: rujukan dihitung
    # bila file perujuk satu folder dengan kandidat, atau baris rujukan menyebut nama folder kandidat.
    import re
    hasil = set()
    for ln in baris:
        perujuk, _, isi = ln.partition(":")
        for b, ps in kand.items():
            if b not in isi or not re.search(r"(?<![\w.-])" + re.escape(b) + r"(?![\w-])", isi):
                continue
            for p in ps:
                d = os.path.dirname(p)
                if perujuk != p and (os.path.dirname(perujuk) == d or (d and os.path.basename(d) in isi)):
                    hasil.add(p)
    return sorted(hasil)


def clipboard_tanpa_kunci():
    """Kode engine yang MENULIS clipboard OS tanpa antrean 'clipboard' (26 Okt 2026: clipboard dipakai bersama semua
    sesi Cowork di satu mesin -> isi tempel bisa tertukar). Aman bila file (atau folder-nya) memakai qk/tempel.js
    (kunci/tempel) atau `antre.py jalan clipboard`. Scratch (_*, .*), cadangan (.bak) dan non-kode dilewati."""
    pola = r"navigator\.clipboard\.write|pbcopy|Set-Clipboard|clip\.exe|write_clipboard"
    tulis = [p for p in sh(["git", "-C", LANE, "grep", "--untracked", "-l", "-E", pola]).splitlines()
             if p.endswith((".js", ".mjs", ".py", ".sh", ".cmd", ".ps1")) and p != "js/qk/tempel.js"
             and not any(s.startswith(("_", ".")) for s in p.split("/"))]
    g = lambda pola: set(sh(["git", "-C", LANE, "grep", "--untracked", "-l", "-E", pola]).splitlines())
    aman = g(r"qk/tempel|/tempel'\)|'jalan','clipboard'")            # file yang mengunci dirinya sendiri
    # peluncur (jl.sh, tulis_run.py) yang menjalankan lib folder itu di dalam `antre.py jalan clipboard`
    folder_aman = {os.path.dirname(p) for p in g(r"antre\.py.{0,40}jalan.{0,10}clipboard|'jalan', 'clipboard'")
                   if not os.path.basename(p).startswith("_") and os.path.dirname(p) not in ("js/qk", "js/cowork")}
    return sorted(p for p in tulis if p not in aman and os.path.dirname(p) not in folder_aman)


def engine():
    """Status repo engine. belumCommit = file tracked yang berubah, KECUALI file argumen/scratch sekali-pakai
    (nama diawali '_' atau '.', mis. js/cowork/_arg.js) — itu ditulis ulang tiap run dan memang tidak di-commit.
    (13 Okt 2026: 17 file + kunci.js/fs2-engine.js tertinggal di MacBook berminggu-minggu tanpa terdeteksi.)"""
    e = {"ada": os.path.isdir(LANE)}
    if not e["ada"]:
        return e
    e["commit"] = sh(["git", "-C", LANE, "log", "-1", "--format=%h %cs"])
    # baris porcelain "XY path" / "R  lama -> baru"; sh() men-strip spasi awal baris pertama -> jangan potong per kolom
    ubah = [re.sub(r'^\s*\S{1,2}\s+', '', l).split(' -> ')[-1].strip('"') for l in
            sh(["git", "-C", LANE, "status", "--porcelain", "-uno"]).splitlines() if l.strip()]
    e["berubahLokal"] = len(ubah)
    e["belumCommit"] = [p for p in ubah if not os.path.basename(p).startswith("_")
                        and not (os.path.basename(p).startswith(".") and os.path.basename(p) not in (".gitignore", ".gitattributes"))]
    e["dirujukBelumAda"] = dirujuk_belum_ada()
    e["clipboardTanpaKunci"] = clipboard_tanpa_kunci()
    # gagal (offline) -> angka di bawah memakai origin terakhir yang diketahui
    try:
        f = subprocess.run(["git", "-C", LANE, "fetch", "-q"], capture_output=True, text=True, timeout=60)
        err = f.stderr or ""
    except Exception as x:
        err = str(x)
    # Pernah terjadi: DNS memblokir github.com -> push gagal diam-diam
    e["githubDns"] = "Could not resolve host" not in err
    e["curloptResolve"] = sh(["git", "-C", LANE, "config", "--local", "--get", "http.curloptResolve"]) or None
    # Author commit per repo (--local), bukan --global (mesin dipakai bersama)
    e["gitIdentitas"] = sh(["git", "-C", LANE, "config", "user.name"]) + " <" + sh(["git", "-C", LANE, "config", "user.email"]) + ">"
    if GIT_IDENT and e["gitIdentitas"] != GIT_IDENT and "--ensure" in sys.argv:
        sh(["git", "-C", LANE, "config", "--local", "user.name", GIT_IDENT.split(" <")[0]])
        sh(["git", "-C", LANE, "config", "--local", "user.email", GIT_IDENT.split("<")[1].rstrip(">")])
        e["gitIdentitasDiperbaiki"] = e["gitIdentitas"]
        e["gitIdentitas"] = sh(["git", "-C", LANE, "config", "user.name"]) + " <" + sh(["git", "-C", LANE, "config", "user.email"]) + ">"
    lr = sh(["git", "-C", LANE, "rev-list", "--left-right", "--count", "HEAD...@{u}"]).split()
    if len(lr) == 2 and all(x.isdigit() for x in lr):
        e["belumPush"], e["tertinggal"] = int(lr[0]), int(lr[1])
    return e


def main():
    r = {"host": socket.gethostname(), "os": platform.system(), "waktu": time.strftime("%Y-%m-%d %H:%M:%S")}
    if "--ensure" in sys.argv and not get("http://127.0.0.1:9222/json/version"):
        r["ensure"] = ensure()
    r["jalur"] = [cek_jalur(n) for n in jalur_list()]
    r["robotJ1Hidup"] = r["jalur"][0]["hidup"]
    r["engine"] = engine()
    r["autostartRobot"] = autostart()
    r["ekstensiDC"] = ekstensi_dc()
    r["antre"] = antre_aktif()
    masalah = []
    if r["ekstensiDC"] is False:
        masalah.append("Ekstensi Desktop Commander belum terpasang di Claude desktop mesin ini (masih bergantung pada plugin se-akun) "
                       "→ pasang ekstensinya sebelum plugin Desktop Commander dicopot dari akun")
    if not r["robotJ1Hidup"]:
        masalah.append("Chrome robot jalur 1 mati → jalankan dengan --ensure")
    elif not r["jalur"][0].get("ekstensiCIC"):
        masalah.append("Ekstensi Claude in Chrome tidak terdeteksi di robot (belum tersambung / belum terpasang)")
    if r["autostartRobot"] is False:
        masalah.append("Autostart Chrome robot belum terpasang" + (" (task hilang: " + ", ".join(AUTOSTART_KURANG) + " -> jalankan autostart\\pasang-windows.cmd)" if AUTOSTART_KURANG else ""))
    e = r["engine"]
    if e.get("belumCommit"):
        masalah.append("Engine berubah tapi belum di-commit (%d file, mis. %s) → git add <file> + commit + push"
                       % (len(e["belumCommit"]), ", ".join(e["belumCommit"][:3])))
    if e.get("dirujukBelumAda"):
        masalah.append("File kode baru dirujuk kode di repo tapi belum di-commit (%d, mis. %s) → git add <file> + commit + push; "
                       "mesin lain rusak tanpa file ini" % (len(e["dirujukBelumAda"]), ", ".join(e["dirujukBelumAda"][:3])))
    if e.get("clipboardTanpaKunci"):
        masalah.append("Kode menulis clipboard OS tanpa antrean 'clipboard' (%d, mis. %s) → pakai js/qk/tempel.js "
                       "(paste sintetis / kunci+tempel)," % (len(e["clipboardTanpaKunci"]), ", ".join(e["clipboardTanpaKunci"][:3])))
    if e.get("githubDns") is False and not e.get("curloptResolve"):
        masalah.append("DNS mesin ini tidak bisa me-resolve github.com -> git -C ~/chrome-lane config --local http.curloptResolve "
                       "\"github.com:443:20.205.243.166,140.82.112.3,140.82.114.4,140.82.113.3\"")
    if GIT_IDENT and e.get("gitIdentitas") and e["gitIdentitas"] != GIT_IDENT:
        masalah.append("Author commit engine = %s, seharusnya %s -> jalankan cek_mesin.py --ensure (set --local) "
                       "" % (e["gitIdentitas"], GIT_IDENT))
    if e.get("belumPush"):
        masalah.append("%d commit engine belum di-push → git pull --rebase --autostash && git push" % e["belumPush"])
    if e.get("tertinggal"):
        masalah.append("Engine tertinggal %d commit dari origin → git -C ~/chrome-lane pull --ff-only" % e["tertinggal"])
    r["masalah"] = masalah
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # console Windows cp1252 crash pada karakter non-ASCII (28 Nov 2026)
    except Exception:
        pass
    print(json.dumps(r, ensure_ascii=False))


if __name__ == "__main__":
    main()
