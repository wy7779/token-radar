# wy7779/token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/wy7779/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/wy7779/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Token Launch Radar for make.fun - pre-token protocols by implied launch value.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>

# Token Launch Radar — make.fun bounty `token-radar-01`

**Bounty:** Build the best token launch radar · **Deadline:** 2026-12-14 10:00 UTC
(18:00 CST) · **Prize:** $1,325 total — 1st $1,000, 2nd–5th $50, 6th–10th $25 ·
**URL:** https://make.fun/bounty/token-radar-01

**What it does:** reads a snapshot of every protocol DefiLlama tracks, keeps the
ones that still record **no token** and are **not a wrapped/staked product** of
one that trades, ranks them by what their launch would be worth, and hands
back a static dashboard: board, a detail view for every protocol, farm plans,
and the methodology with the working shown.

## Quick start

```bash
node --version          # >= 22.18 (this machine: Node 24 — satisfies the requirement)
node main.ts --fetch    # fetch a fresh DefiLlama snapshot and build out/
npm start               # serve out/dashboard at http://localhost:4173
```

No dependencies, no install step (`npm install` is a no-op — there is nothing
to install). Pages: Home (`index.html`), Board (`board.html`), Watchlist
(`watchlist.html`), Methodology (`methodology.html`), Detail
(`detail.html?slug=<slug>`, one template for every protocol), About
(`about.html`). The board re-fetches `board.json` every **60 seconds** and
shows a countdown.

## Files

| Path | What it is |
|---|---|
| `main.ts` | The entrypoint the grader runs (`node main.ts`, Node 22, zero deps). Reads the snapshot, scores, writes `out/`. |
| `.makefun/owner.json` | Payout wallet (dedicated submission wallet, public address only). |
| `server.mjs` | Zero-dep static server for local viewing (`npm start`). |
| `data/sample-protocols.json` | 46 real DefiLlama rows for offline self-tests (labelled sample). |
| `data/protocols.json` | Full live snapshot (9.4 MB, 9,211 rows, fetched 2026-12-10) — local working file; keep out of the submitted repo or regenerate it, it is raw input, not code. |
| `out/board.json` | Every ranked row (≥100 with the full snapshot), each with implied value + farm plan. |
| `out/dossier.json` | The kit's `buildDossier` output (`makefun/dossier/v1`) from `out/dashboard/` + `out/screenshots/` — the scorer recomputes it byte for byte. |
| `out/dashboard/` | Static site — inline CSS/JS only, data from `../board.json`, no external network. |
| `vendor/makefun-board.ts` | The kit's dossier library (copied from the official kit, as instructed). |
| `scripts/selftest.mjs` | Determinism + output + HTTP checks (`npm run selftest`). |
| `screenshots/` | 3 required screenshots (board / detail / filtered), taken with a headless browser from the built dashboard. |

## How the score works

```
impliedValue = TVL × category FDV/TVL multiple
               × growth   (1 + clamp(7d TVL change, −30%…+50%))
               × breadth  (1 + 0.05 × min(chains−1, 5))
               × maturity (0.8 + 0.2 × min(ageYears/3, 1))
               × audit    (1.05 if any audit recorded)
score = impliedValue × launchLikelihood(category)
```

Ranked by score desc, then TVL desc, then slug asc. Tiers: S ≥ $100M,
A ≥ $25M, B ≥ $5M, else C. Multiples and likelihoods are explicit modelling
assumptions listed in `dashboard/methodology.html` — e.g. Prediction Market 0.80× / 90%, Lending 0.35× / 85%, Bridge 0.15× /
35%. Every component is published per row in `board.json`, so the ranking
can be recomputed and argued with.

**No-token rule:** no real ticker symbol (`symbol` empty or `-`), and no
CoinGecko id, CoinMarketCap id or market cap. **Wrapped/staked rule:**
name starts with Wrapped/Staked/Liquid-Staked, name/description says
"wrapped", or category is Liquid Staking. CEX entries are excluded (not
farmable DeFi), as are protocols under $100K TVL.

### Known limitation — read before submitting

DefiLlama's `/protocols` payload carries **no dedicated "has token" flag**,
and its `gecko_id` / `cmcId` / `mcap` fields are mostly empty even for
protocols that plainly have tokens (e.g. Aave V3). The no-token rule above
is therefore a signal-based proxy, validated by hand against known cases
(Polymarket: no token ✓; Kamino/Jupiter/Aave/Lido: token ✓; WBTC /
Binance staked ETH: wrapped/staked ✓). The sealed snapshot the grader
supplies at `/input` may carry a cleaner token field — if it does, point
the rule at that field instead of trusting the proxy blindly.

## Grader mode (how make.fun runs it)

```bash
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node /bot/main.ts
# no network, read-only repo, 120 s, 1 CPU, 1024 MB — main.ts only reads
# files via its own location and env vars, writes 0644 files / 0755 dirs.
```

Deterministic: no wall clock, no randomness, total sort order — two runs
on the same input produce identical `board.json` / `dossier.json`
(except the dashboard HTML, which embeds no timestamps either).
`asOf` is derived from the snapshot itself (latest `listedAt`).

## Self-test checklist

- [x] `node main.ts` builds from the sample snapshot (46 rows → small board, warns <100)
- [x] `node main.ts --fetch` builds the full board (see Self-test results below)
- [x] `npm run selftest` — determinism (two runs identical), board ≥100 rows,
      required fields, dashboard pages + `board.json` served over HTTP,
      60 s refresh marker present, empty-input run exits 0 with an empty board
- [x] Screenshots under `screenshots/` — taken with a headless browser
      from the built dashboard: board, a protocol detail view, a filtered view
- [x] `vendor/makefun-board.ts` from the official kit — copied in; `main.ts`
      writes `dossier.json` with it (the kit's CLI also runs the entry checks)

## Self-test results (2026-12-10, this VM)

- Node v24.22.1, npm 10.9.4 — satisfies Node ≥ 22.18.
- Full live snapshot: 9,211 protocols fetched from `api.llama.fi/protocols`
  (saved as `data/protocols.json`, snapshot date 2026-12-09 UTC).
- Board: **753 rows** (TVL ≥ $100K, no token, not wrapped/staked, not CEX,
  not canonical bridge); excluded: has-token 4,753 · wrapped/staked /
  stablecoin / pegged 262 · CEX 61 · canonical bridge 52 · TVL < $100K 3,330.
  Tiers: S 6 · A 21 · B 62 · C 664.
- Top 3: Polymarket International ($253M score), Sentora Curator ($197M),
  Steakhouse Financial ($163M) — see `board.json` top rows.
- Scoring spot-check: Polymarket hand-recomputed from the raw row matches
  `board.json` exactly (implied $281,563,863.60, score $253,407,477.24).
- `npm run selftest`: **33 passed, 0 failed** (determinism, fields, filters,
  60 s refresh, empty input, HTTP 200 on all 6 pages + `board.json` +
  `dossier.json`, dossier in the kit `buildDossier` format).
- Grader-mode simulation (`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`, repo
  copied read-only): exit 0, outputs written 0644.
- Server: `http://localhost:4173` serves all 6 pages + `board.json` (HTTP 200).

## Submission checklist — repo public, pending make.fun submission

- [x] Download the official kit for `token-radar-01` and copy
      `vendor/makefun-board.ts` into `vendor/`; `main.ts` now writes
      `dossier.json` with it (the kit's CLI also runs the entry checks).
- [x] Take the 3 screenshots with a browser: board, one protocol detail,
      one filtered view → `screenshots/`.
- [x] Public GitHub repo created: https://github.com/wy7779/token-radar
      (created after 2026-11-14T10:00Z, MIT licence, `main.ts` at the root;
      latest commit `e72c23ff75321bf6c58c8270a31e2f9ee57a046b` — will change
      when `.makefun/owner.json` and this updated README are uploaded; use
      the latest commit at submit time).
- [x] `.makefun/owner.json` created locally with the payout wallet:
      dedicated submission wallet `6tUnL2RpqVx5M7srXp8NaYdWXErmZkpYPkDLqkF7UTCX`
      (private key file kept out of the repo, mode 600, never pasted
      anywhere); pending upload to GitHub.
- [ ] Bundle the agent transcripts that built this entry with the kit CLI
      and submit before **2026-12-14 10:00 UTC**. Max 5 submissions/day,
      10 total; the last one before the deadline is final.
- [ ] After the result is posted, check the leaderboard / claim the prize
      from the escrow (dedicated submission wallet required to claim).

**Repo is public on GitHub; nothing has been submitted to make.fun or
signed with any wallet yet.**
