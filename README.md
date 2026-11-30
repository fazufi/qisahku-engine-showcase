# chrome-lane — multi-session browser automation over CDP

Production browser-automation core behind **Qisahku**, an Indonesian online children's-book store that runs
eight marketplace storefronts from several macOS and Windows machines. Several AI-agent sessions (and humans)
work on the same machines and the same browser profiles at the same time; this repo is the layer that keeps
them from stepping on each other.

This is a curated, sanitized excerpt of a larger private engine. Marketplace-specific helpers, internal
endpoints, credentials and business logic are intentionally **not** included.

## The problem

- One Chrome profile holds the login cookies, so every session must share it — but "the active tab",
  "the front window" and the OS clipboard are global and get hijacked by whoever touched them last.
- Some seller sites keep **the active account in a cookie**: one session switching account silently
  redirects every other session's requests to the wrong store.
- Bursty API work from several sessions against one host trips anti-bot limits.
- Sessions die mid-task (relay drops, machine sleeps), leaving locks, tabs and Chrome processes behind.

## Architecture

```mermaid
flowchart TD
    A[Agent session A] -->|--owner A| CL[chrome-lane.js]
    B[Agent session B] -->|--owner B| CL
    CL -->|CDP target id| T1[Lane = tab owned by A]
    CL -->|CDP target id| T2[Lane = tab owned by B]
    CL --- L[(host locks / slots\naccount claims\nlane registry)]
    A --> Q[antre.py\nnamed per-machine queue]
    B --> Q
    Q --> CB[tempel.js\nclipboard-safe paste]
    H[cek_mesin.py] -.health check.-> CL
    H -.-> Q
```

## Components

| File | What it does |
|---|---|
| [`chrome-lane.js`](chrome-lane.js) | CLI that gives each session its own **lane** (a tab addressed only by CDP target id — never "the active tab"). Every command prints one JSON line. |
| [`js/qk/antre.py`](js/qk/antre.py) | Named, cross-platform **queue lock** per machine for steps that must not run concurrently (shared data folders, spreadsheet output, carts). |
| [`js/qk/tempel.js`](js/qk/tempel.js) | **Clipboard-safe paste** into Google Sheets/Docs: synthetic `ClipboardEvent` first; real OS clipboard only inside the `clipboard` queue, with read-back verification. |
| [`cek_mesin.py`](cek_mesin.py) | One-command **machine health check**: robot Chrome per port, extension presence, autostart tasks, active queues, repo drift, DNS, git identity. |

### chrome-lane.js highlights

- **Ownership.** Every lane is registered to an `--owner` (one ID per session, `chrome-lane sesi`
  generates `host-time-random`). Sessions can only load/eval/close their own lanes.
- **Host locks with slots.** `lock <name>` serializes request bursts across processes. Locks are atomic files,
  re-entrant for the same owner and process chain, released immediately when the holder PID dies
  (`CHROME_LANE_LOCK_PID`), and a configurable number of slots allow N parallel holders
  (`CHROME_LANE_SLOTS='{"api-x":3}'`).
- **Account guard.** For a site that keeps the active account in a cookie (`CHROME_LANE_GUARD_ORIGIN`), each
  owner *claims* an account. Every call on that origin takes the turn lock, reads the active account through a
  site-specific probe kept outside the repo (`CHROME_LANE_ACCOUNT_PROBE`), and refuses with `TOKO_BEDA` —
  without running any code — if another session changed it. Timed-out scripts on that origin trigger a reload
  so they cannot keep running after the lock is released.
- **Self-cleaning.** `akhiri <session>` closes only that session's lanes, claims and locks, then quits the
  robot Chrome only if it is truly empty. `rapikan [hours]` sweeps lanes idle past a threshold but skips any
  lane whose session still holds a lock, a live queue, recent engine activity or an explicit `.tahan` marker.
- **Cross-platform launch.** Auto-detects Chrome on macOS, Windows and Linux; separate profile and CDP port per
  "robot", so several robots can run side by side on one machine; boot is guarded against double spawn.

Proven in production: three sessions working three different seller accounts in parallel on one machine,
and three concurrent API lanes against one host without throttling.

### Not included, described only

- **Safe agent-browser wrapper.** A Python wrapper around `agent-browser` (CDP CLI) that pins it to the
  session's own lane and enforces guard rails in code: write actions need the turn lock and a matching
  account; auth vaults, cookie/storage writes, network routing, clipboard and password/OTP fields are refused;
  23-rule self-test.
- **Marketplace helpers.** Per-site libraries (product, promo, stock, order flows) built by recording the UI's
  own API calls once, then replaying them through lanes with dry-run, read-back and rate limits.
- **Session keeper.** Cookie backup/restore so robots rarely need to log in again.

## Quick start

```bash
npm install                      # Node 18+, Chrome installed
node chrome-lane.js ensure       # start the robot Chrome (own profile, CDP port 9222)
S=$(node chrome-lane.js sesi | jq -r .sesi)
ID=$(node chrome-lane.js --owner "demo-$S" new demo | jq -r .id)
node chrome-lane.js --owner "demo-$S" load "$ID" https://example.com
echo 'return document.title' > title.js
node chrome-lane.js --owner "demo-$S" js "$ID" title.js     # {"ok":true,"value":"Example Domain",...}
node chrome-lane.js akhiri "$S"                              # close everything this session opened

python3 js/qk/antre.py jalan report -- ./build-report.sh    # second caller waits instead of overwriting
python3 cek_mesin.py                                         # health check as JSON
```

Useful env: `CHROME_LANE_PORT`, `CHROME_LANE_PROFILE`, `CHROME_LANE_DIR`, `CHROME_LANE_EXTRA_ARGS`
(e.g. `--headless=new`), `CHROME_LANE_SLOTS`, `CHROME_LANE_GUARD_ORIGIN`, `CHROME_LANE_GUARD_LOCK`,
`CHROME_LANE_ACCOUNT_PROBE`, `CEK_GIT_IDENT`. Full command list: `node chrome-lane.js help`.

## Notes

- Code comments are in Indonesian (the team's working language).
- Built AI-assisted: designed, reviewed and operated by the author, with much of the code written together
  with Claude.
- Platform: Node 18+, Python 3, Chrome/Chromium. Tested on macOS and Windows.

## Ringkasan (Bahasa Indonesia)

Inti otomasi browser yang dipakai di produksi oleh Qisahku (toko buku anak online, 8 toko marketplace,
beberapa mesin macOS/Windows). Banyak sesi agen AI bekerja bersamaan di mesin dan profil Chrome yang sama;
`chrome-lane` memberi tiap sesi tab sendiri, kunci host antar proses, penjaga akun aktif, antrean per mesin,
tempel tanpa bentrok clipboard, dan cek kesehatan mesin. Ini cuplikan yang sudah dibersihkan dari engine
privat — helper marketplace, endpoint internal, dan kredensial tidak disertakan.

## License

[MIT](LICENSE)
