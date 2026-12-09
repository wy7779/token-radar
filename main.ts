// Token Launch Radar — make.fun bounty token-radar-01
//
// Reads a snapshot of every protocol DefiLlama tracks, finds the ones that
// still record no token and are not a wrapped / staked product of one that
// trades, ranks them by what their launch would be worth, and writes:
//   <out>/board.json        — every ranked row (>= 100), with implied value + farm plan
//   <out>/dossier.json      — run summary: inputs, exclusions, formula, counts
//   <out>/dashboard/        — static site, renders with no external network
//
// Run (Node >= 22.18, zero dependencies, TypeScript run as-is):
//   node main.ts                 — input: data/protocols.json, else data/sample-protocols.json
//   node main.ts --fetch         — fetch a fresh snapshot from api.llama.fi (dev only)
//   node main.ts --input <file|dir> --out <dir>
// Grader mode (no network, read-only repo at /bot):
//   MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node /bot/main.ts
//
// Deterministic: no wall clock, no randomness, total sort order. The only
// date in the output is `asOf`, derived from the snapshot itself.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const DAY_MS = 86_400_000;
const MIN_TVL_USD = 100_000; // rows below this carry no usable launch signal
const REFRESH_SECONDS = 60;

// ---------------------------------------------------------------------------
// Input shape (DefiLlama /protocols rows; the sealed snapshot uses the same
// field names). Only the fields below are read; everything else is ignored.
// ---------------------------------------------------------------------------
type RawProtocol = {
  id?: string | number;
  name?: string;
  symbol?: string | null;
  url?: string;
  description?: string;
  chain?: string;
  audits?: string | number;
  gecko_id?: string | null;
  cmcId?: string | number | null;
  category?: string;
  chains?: string[];
  twitter?: string;
  listedAt?: number;
  slug?: string;
  tvl?: number;
  change_1h?: number | null;
  change_1d?: number | null;
  change_7d?: number | null;
  mcap?: number | null;
};

type FarmPlan = { steps: string[]; effort: string; risk: string; why: string };
type BoardRow = {
  rank: number;
  slug: string;
  name: string;
  category: string;
  chains: string[];
  primaryChain: string;
  tvlUsd: number;
  impliedValueUsd: number;
  scoreUsd: number;
  launchLikelihood: number;
  tier: string;
  change1dPct: number | null;
  change7dPct: number | null;
  listedAt: number | null;
  ageDays: number | null;
  audits: number;
  url: string;
  twitter: string;
  description: string;
  components: { fdvTvlMultiple: number; growthFactor: number; breadthFactor: number; maturityFactor: number; auditFactor: number };
  farmPlan: FarmPlan;
};

// FDV/TVL comparables: what a tokenised peer is worth per $1 of TVL.
// These are explicit modelling assumptions (see dashboard/methodology.html),
// not market data — the point is that the ranking is reproducible and the
// working is shown, so a reader can disagree with a number and re-rank.
const FDV_TVL: Record<string, number> = {
  "Prediction Market": 0.8,
  "Restaking": 0.6,
  "Collateral Markets": 0.6,
  "Launchpad": 0.6,
  "RWA": 0.5,
  "Derivatives": 0.4,
  "Lending": 0.35,
  "CDP": 0.35,
  "DEX Aggregator": 0.35,
  "Dexs": 0.3,
  "Yield": 0.3,
  "Yield Aggregator": 0.3,
  "Liquid Staking": 0.25,
  "Farm": 0.25,
  "Bridge": 0.15,
  "Canonical Bridge": 0.12,
  "Risk Curators": 0.2,
  "Onchain Capital Allocator": 0.2,
  "CDP Manager": 0.3,
  "Basis Trading": 0.35,
  "SoFi": 0.4,
  "Interface": 0.2,
  "Oracle": 0.3,
};
const DEFAULT_MULTIPLE = 0.3;

// How likely is this kind of protocol to launch its own token at all?
// A bridge mostly moves other people's assets; a lending market or a
// prediction market is far more likely to need a governance/incentive token.
const LIKELIHOOD: Record<string, number> = {
  "Prediction Market": 0.9,
  "Lending": 0.85,
  "Dexs": 0.85,
  "Restaking": 0.85,
  "Derivatives": 0.8,
  "Yield": 0.8,
  "Launchpad": 0.8,
  "RWA": 0.75,
  "CDP": 0.75,
  "Collateral Markets": 0.8,
  "Farm": 0.7,
  "DEX Aggregator": 0.7,
  "Yield Aggregator": 0.7,
  "Basis Trading": 0.7,
  "SoFi": 0.7,
  "CDP Manager": 0.6,
  "Interface": 0.5,
  "Oracle": 0.5,
  "Risk Curators": 0.4,
  "Onchain Capital Allocator": 0.4,
  "Bridge": 0.35,
  "Canonical Bridge": 0.25,
  "Liquid Staking": 0.3,
};
const DEFAULT_LIKELIHOOD = 0.6;

const WRAPPED_NAME = /^(wrapped|staked|liquid[ -]?staked)\b/i;
const WRAPPED_WORD = /\bwrapped\b/i;
const STAKED_WORD = /\bstaked\b/i;
// Stablecoins the token-signal proxy misses: the product IS the token
// (DefiLlama lists them with symbol "-").
const STABLE_SLUGS = new Set(["usdd", "usdt0", "usd0", "dai", "lusd", "susd", "gho", "usde", "usdx", "usdb"]);
const STABLE_DESC = /(decentralized stablecoin|stablecoin pegged|\bis a stablecoin\b)/i;
const PEGGED = /\bpegged\b/i;

function hasTokenSignal(p: RawProtocol): boolean {
  const sym = typeof p.symbol === "string" ? p.symbol.trim() : "";
  if (sym !== "" && sym !== "-" && sym !== "—") return true;
  if (typeof p.gecko_id === "string" && p.gecko_id.trim() !== "") return true;
  if (p.cmcId !== null && p.cmcId !== undefined && String(p.cmcId).trim() !== "") return true;
  if (typeof p.mcap === "number" && p.mcap > 0) return true;
  return false;
}

function isWrappedOrStakedProduct(p: RawProtocol): boolean {
  const name = p.name ?? "";
  const desc = p.description ?? "";
  if (WRAPPED_NAME.test(name)) return true;
  if (WRAPPED_WORD.test(name) || WRAPPED_WORD.test(desc.slice(0, 200))) return true;
  if (STAKED_WORD.test(name)) return true;
  if (p.category === "Liquid Staking") return true;
  // A pegged token (e.g. "Binance Bridge pegged BTC") is a wrapped asset.
  if (PEGGED.test(name) || PEGGED.test(desc.slice(0, 200))) return true;
  // A stablecoin is itself a traded token, even when the snapshot says "-".
  if (STABLE_SLUGS.has((p.slug ?? "").toLowerCase())) return true;
  if (STABLE_DESC.test(desc.slice(0, 200))) return true;
  return false;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}
function round(n: number): number {
  return Math.round(n * 100) / 100;
}
function money(n: number): string {
  if (n >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(0) + "K";
  return "$" + n.toFixed(0);
}
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Farm plans: generic per category, filled in with the protocol's own chain
// and name. These are starting points for a reader to research, not advice:
// every plan ends with a check-the-official-docs step and a risk note.
// ---------------------------------------------------------------------------
const FARM_BY_CATEGORY: Record<string, { steps: string[]; effort: string; risk: string }> = {
  Lending: {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Supply a major asset (ETH / stablecoin) to {name} as collateral.",
      "Borrow a small amount against it to show two-sided usage, then repay.",
      "Repeat supply/borrow in separate weeks rather than once — consistent usage counts more than size.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Medium — 3–4 sessions over 2+ weeks",
    risk: "Smart-contract risk on supplied funds; borrow rates and liquidation if collateral falls.",
  },
  Dexs: {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Swap in both directions on {name} across several days (small, real trades).",
      "Provide liquidity to a major pool and keep it in place for at least a week.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Low–Medium — weekly swaps + one LP position",
    risk: "Impermanent loss on LP; smart-contract risk.",
  },
  "Prediction Market": {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Trade on several markets on {name} — both sides, over multiple days.",
      "Provide liquidity where the market supports it.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Low — a few trades a week",
    risk: "You can lose the stake on a wrong outcome; market odds move fast.",
  },
  Derivatives: {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Open and close small perpetual / options positions on {name} over several days.",
      "Keep positions modest and use a stop — volume matters more than size.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Medium — needs active management",
    risk: "Leverage can liquidate a position quickly; funding fees add up.",
  },
  Yield: {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Deposit into a {name} vault / strategy and leave it running.",
      "Harvest / compound on the protocol's own schedule, not daily.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Low — deposit and hold",
    risk: "Strategy and smart-contract risk; yields are not guaranteed.",
  },
  RWA: {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Complete any KYC / eligibility step {name} requires for its real-world assets.",
      "Hold a position in its tokenised asset for a full cycle if the terms allow.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Medium — eligibility steps take time",
    risk: "Issuer / custodian risk on top of smart-contract risk; assets may be locked.",
  },
  Restaking: {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Restake ETH / LST through {name} and keep the position staked.",
      "Delegate to more than one operator if the protocol supports it.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Low — stake and hold",
    risk: "Slashing / restaking risk stacks on top of staking risk; withdrawals can be slow.",
  },
  "Collateral Markets": {
    steps: [
      "Bridge to {chain} and hold gas for transactions.",
      "Deposit collateral into {name} and use it across more than one market.",
      "Keep the position open for several weeks.",
      "Check {name}'s official docs / X for a points program before depositing.",
    ],
    effort: "Medium — 2–3 sessions",
    risk: "Smart-contract risk; collateral can be liquidated if its value falls.",
  },
};

const FARM_DEFAULT: { steps: string[]; effort: string; risk: string } = {
  steps: [
    "Bridge to {chain} and hold gas for transactions.",
    "Use {name}'s core feature with a real, modest position.",
    "Return in separate weeks — consistent usage counts more than a single visit.",
    "Check {name}'s official docs / X for a points program before depositing.",
  ],
  effort: "Low–Medium",
  risk: "Smart-contract risk on deposited funds; read the docs before depositing.",
};

function farmPlan(p: RawProtocol, primaryChain: string): FarmPlan {
  const tpl = FARM_BY_CATEGORY[p.category ?? ""] ?? FARM_DEFAULT;
  const fill = (s: string) => s.replaceAll("{chain}", primaryChain).replaceAll("{name}", p.name ?? "this protocol");
  const why =
    (p.category ?? "DeFi") + " on " + primaryChain + " with " + money(p.tvl ?? 0) +
    " TVL and no token yet: if it launches, early users are the usual recipients.";
  return { steps: tpl.steps.map(fill), effort: tpl.effort, risk: tpl.risk, why };
}

function scoreRow(p: RawProtocol, asOfMs: number): BoardRow | null {
  const tvl = typeof p.tvl === "number" && Number.isFinite(p.tvl) ? p.tvl : 0;
  if (tvl < MIN_TVL_USD) return null;
  const category = p.category ?? "Unknown";
  const chains = Array.isArray(p.chains) && p.chains.length > 0 ? p.chains : [p.chain ?? "Multi-Chain"];
  const primaryChain = chains[0];
  const multiple = FDV_TVL[category] ?? DEFAULT_MULTIPLE;
  const likelihood = LIKELIHOOD[category] ?? DEFAULT_LIKELIHOOD;
  const growthFactor = 1 + clamp(((p.change_7d ?? 0) || 0) / 100, -0.3, 0.5);
  const breadthFactor = 1 + 0.05 * Math.min(Math.max(chains.length - 1, 0), 5);
  const listedAt = typeof p.listedAt === "number" ? p.listedAt : null;
  const ageDays = listedAt !== null ? Math.max(0, Math.floor((asOfMs - listedAt * 1000) / DAY_MS)) : null;
  const maturityFactor = ageDays === null ? 0.9 : 0.8 + 0.2 * Math.min(ageDays / (3 * 365), 1);
  const audits = Number.parseInt(String(p.audits ?? "0"), 10) || 0;
  const auditFactor = audits > 0 ? 1.05 : 1;
  const implied = tvl * multiple * growthFactor * breadthFactor * maturityFactor * auditFactor;
  const score = implied * likelihood;
  return {
    rank: 0,
    slug: p.slug ?? String(p.id ?? (p.name ?? "unknown")).toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name: p.name ?? "Unknown",
    category,
    chains,
    primaryChain,
    tvlUsd: round(tvl),
    impliedValueUsd: round(implied),
    scoreUsd: round(score),
    launchLikelihood: likelihood,
    tier: "",
    change1dPct: typeof p.change_1d === "number" ? round(p.change_1d) : null,
    change7dPct: typeof p.change_7d === "number" ? round(p.change_7d) : null,
    listedAt,
    ageDays,
    audits,
    url: p.url ?? "",
    twitter: p.twitter ?? "",
    description: (p.description ?? "").slice(0, 400),
    components: {
      fdvTvlMultiple: multiple,
      growthFactor: round(growthFactor),
      breadthFactor: round(breadthFactor),
      maturityFactor: round(maturityFactor),
      auditFactor,
    },
    farmPlan: farmPlan(p, primaryChain),
  };
}

// ---------------------------------------------------------------------------
// Input loading
// ---------------------------------------------------------------------------
function parseProtocols(text: string): RawProtocol[] {
  const data: unknown = JSON.parse(text);
  const arr = Array.isArray(data) ? data : (data as { protocols?: unknown[] }).protocols;
  if (!Array.isArray(arr)) return [];
  return arr.filter((x) => x !== null && typeof x === "object") as RawProtocol[];
}

function loadFromDir(dir: string): { rows: RawProtocol[]; source: string; asOfMs: number } {
  const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".json")).sort();
  const rows: RawProtocol[] = [];
  let asOfMs = 0;
  for (const f of files) {
    try {
      rows.push(...parseProtocols(readFileSync(join(dir, f), "utf8")));
      asOfMs = Math.max(asOfMs, statSync(join(dir, f)).mtimeMs);
    } catch { /* skip unreadable files */ }
  }
  const seen = new Set<string>();
  const deduped = rows.filter((p) => {
    const key = (p.slug ?? "") + "|" + (p.name ?? "");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { rows: deduped, source: "dir:" + dir + " (" + files.join(", ") + ")", asOfMs };
}

function loadFromFile(file: string): { rows: RawProtocol[]; source: string; asOfMs: number } {
  const st = statSync(file, { throwIfNoEntry: false });
  return { rows: parseProtocols(readFileSync(file, "utf8")), source: "file:" + file, asOfMs: st ? st.mtimeMs : 0 };
}

async function fetchLive(): Promise<{ rows: RawProtocol[]; source: string; asOfMs: number }> {
  const res = await fetch("https://api.llama.fi/protocols", { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error("DefiLlama returned HTTP " + res.status);
  const text = await res.text();
  return { rows: parseProtocols(text), source: "live:https://api.llama.fi/protocols", asOfMs: Date.now() };
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------
type Args = { input?: string; out: string; fetch: boolean };
function parseArgs(argv: string[]): Args {
  const args: Args = { out: join(ROOT, "out"), fetch: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input" && argv[i + 1]) args.input = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) args.out = resolve(argv[++i]);
    else if (argv[i] === "--fetch") args.fetch = true;
  }
  if (process.env.MAKEFUN_OUTPUT_DIR) args.out = resolve(process.env.MAKEFUN_OUTPUT_DIR);
  if (process.env.MAKEFUN_INPUT_DIR) args.input = process.env.MAKEFUN_INPUT_DIR;
  return args;
}

async function resolveInput(args: Args): Promise<{ rows: RawProtocol[]; source: string; usedSample: boolean; asOfMs: number }> {
  if (args.input) {
    const st = statSync(args.input, { throwIfNoEntry: false });
    if (st?.isDirectory()) return { ...loadFromDir(args.input), usedSample: false };
    if (st?.isFile()) return { ...loadFromFile(args.input), usedSample: false };
    console.error("warning: --input path not found: " + args.input + " — falling back");
  }
  const liveFile = join(ROOT, "data", "protocols.json");
  if (existsSync(liveFile)) return { ...loadFromFile(liveFile), usedSample: false };
  if (args.fetch) {
    try {
      return { ...(await fetchLive()), usedSample: false };
    } catch (e) {
      console.error("warning: live fetch failed (" + (e as Error).message + ") — falling back to sample snapshot");
    }
  }
  const sample = join(ROOT, "data", "sample-protocols.json");
  return { ...loadFromFile(sample), usedSample: true };
}

function tierFor(score: number): string {
  if (score >= 100_000_000) return "S";
  if (score >= 25_000_000) return "A";
  if (score >= 5_000_000) return "B";
  return "C";
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { rows, source, usedSample, asOfMs: inputAsOfMs } = await resolveInput(args);
  const total = rows.length;

  // asOf is the snapshot file's date (or the fetch date), so two runs on
  // the same input produce byte-identical output. Falls back to the latest
  // listing date in the data if no file date exists.
  const maxListed = rows.reduce((m, p) => Math.max(m, typeof p.listedAt === "number" ? p.listedAt : 0), 0);
  const asOfMs = inputAsOfMs > 0 ? inputAsOfMs : maxListed > 0 ? maxListed * 1000 : 0;
  const asOf = asOfMs > 0 ? new Date(asOfMs).toISOString().slice(0, 10) : "unknown";

  let hasToken = 0;
  let wrapped = 0;
  let cex = 0;
  let canonicalBridge = 0;
  let lowTvl = 0;
  const scored: BoardRow[] = [];
  for (const p of rows) {
    if (hasTokenSignal(p)) { hasToken++; continue; }
    if (isWrappedOrStakedProduct(p)) { wrapped++; continue; }
    if (p.category === "CEX") { cex++; continue; }
    // Canonical bridges are run by the chain itself, not independent
    // protocols that would launch a token.
    if (p.category === "Canonical Bridge") { canonicalBridge++; continue; }
    const row = scoreRow(p, asOfMs);
    if (row === null) { lowTvl++; continue; }
    scored.push(row);
  }
  scored.sort((a, b) => b.scoreUsd - a.scoreUsd || b.tvlUsd - a.tvlUsd || (a.slug < b.slug ? -1 : 1));
  scored.forEach((r, i) => { r.rank = i + 1; r.tier = tierFor(r.scoreUsd); });

  const outDir = args.out;
  const dashDir = join(outDir, "dashboard");
  mkdirSync(dashDir, { recursive: true });

  const board = {
    title: "Token Launch Radar — pre-token protocols by implied launch value",
    asOf,
    dataSource: usedSample ? "sample snapshot (data/sample-protocols.json, real DefiLlama rows)" : source,
    refreshSeconds: REFRESH_SECONDS,
    minTvlUsd: MIN_TVL_USD,
    rows: scored,
  };
  const dossier = {
    competition: "token-radar-01",
    title: "Build the best token launch radar",
    asOf,
    dataSource: board.dataSource,
    method: {
      noTokenRule: "No token signal: symbol is empty or '-', and gecko_id, cmcId and mcap are all empty. (DefiLlama's /protocols payload carries no dedicated token flag; see README limitations.)",
      wrappedRule: "Excluded when the name starts with Wrapped/Staked/Liquid-Staked, the name/description says 'wrapped' or 'pegged', or category is Liquid Staking. Known stablecoins (USDD, USDT0, DAI, ...) are also excluded: the product is itself a traded token even when the snapshot lists symbol '-'.",
      cexRule: "Centralised exchanges excluded: not farmable DeFi protocols. Canonical Bridges excluded too: chain-operated infrastructure, not independent protocols.",
      minTvlUsd: MIN_TVL_USD,
      formula: "impliedValue = TVL x category FDV/TVL multiple x growthFactor(7d change, -30%..+50%) x breadthFactor(1 + 0.05 x min(chains-1, 5)) x maturityFactor(0.8 + 0.2 x min(ageYears/3, 1)) x auditFactor(1.05 if audited); score = impliedValue x launchLikelihood(category). Rank by score desc, then TVL desc, then slug asc.",
      multiples: FDV_TVL,
      likelihoods: LIKELIHOOD,
    },
    counts: { totalProtocols: total, excludedHasToken: hasToken, excludedWrappedOrStaked: wrapped, excludedCex: cex, excludedCanonicalBridge: canonicalBridge, excludedLowTvl: lowTvl, boardRows: scored.length },
    top10: scored.slice(0, 10).map((r) => ({ rank: r.rank, name: r.name, slug: r.slug, category: r.category, tvlUsd: r.tvlUsd, impliedValueUsd: r.impliedValueUsd, scoreUsd: r.scoreUsd })),
    tiers: {
      S: scored.filter((r) => r.tier === "S").length,
      A: scored.filter((r) => r.tier === "A").length,
      B: scored.filter((r) => r.tier === "B").length,
      C: scored.filter((r) => r.tier === "C").length,
    },
    note: "dossier.json is generated by main.ts in this working copy. At submission time the kit's vendor/makefun-board.ts regenerates/validates it — see README.md submission checklist.",
  };

  const writeJson = (path: string, value: unknown) => {
    writeFileSync(path, JSON.stringify(value, null, 1) + "\n", "utf8");
    chmodSync(path, 0o644);
  };
  writeJson(join(outDir, "board.json"), board);
  writeJson(join(outDir, "dossier.json"), dossier);
  writeJson(join(dashDir, "board.json"), board);
  writeDashboard(dashDir, board, dossier);

  console.log("token-radar: " + total + " protocols in, " + scored.length + " rows out");
  console.log("  excluded: hasToken=" + hasToken + " wrapped/staked=" + wrapped + " cex=" + cex + " canonicalBridge=" + canonicalBridge + " tvl<" + money(MIN_TVL_USD) + "=" + lowTvl);
  console.log("  asOf=" + asOf + " source=" + board.dataSource);
  console.log("  wrote " + outDir + "/board.json, dossier.json, dashboard/");
  if (usedSample) console.error("warning: built from the bundled SAMPLE snapshot (46 rows) — run `node main.ts --fetch` for the full live snapshot");
  if (scored.length < 100) console.error("warning: board has only " + scored.length + " rows (bounty needs >= 100) — use the full snapshot, not the sample");
}

main().catch((e) => { console.error("token-radar failed: " + (e as Error).message); process.exit(1); });

// ---------------------------------------------------------------------------
// Dashboard (static, no external network: inline CSS/JS only, data from
// ./board.json served beside the pages; auto-refresh every 60 s)
// ---------------------------------------------------------------------------
const CSS = `
:root{--bg:#0b0f14;--panel:#121a23;--line:#22303e;--txt:#e6edf3;--mut:#8b98a5;--acc:#3fb950;--gold:#d29922;--red:#f85149;--blue:#58a6ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:15px/1.55 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:var(--blue);text-decoration:none}a:hover{text-decoration:underline}
header{border-bottom:1px solid var(--line);background:#0d131a;position:sticky;top:0;z-index:5}
.nav{max-width:1080px;margin:0 auto;padding:12px 16px;display:flex;gap:18px;align-items:center;flex-wrap:wrap}
.nav b{font-size:17px}.nav b span{color:var(--acc)}
.nav a{color:var(--txt);opacity:.85}.nav a.on{color:var(--acc);font-weight:700}
main{max-width:1080px;margin:0 auto;padding:20px 16px 60px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin:14px 0}
.mut{color:var(--mut)}.small{font-size:13px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
th{color:var(--mut);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
tr:hover td{background:#0f1720}.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;font-weight:700}
.tier-S{background:#3fb95033;color:#3fb950}.tier-A{background:#58a6ff33;color:#58a6ff}.tier-B{background:#d2992233;color:#d29922}.tier-C{background:#8b98a533;color:#8b98a5}
input,select{background:#0b0f14;color:var(--txt);border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-size:14px}
.filters{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}
h1{font-size:26px;margin:6px 0}h2{font-size:20px;margin:18px 0 8px}h3{font-size:16px}
code{background:#0b0f14;border:1px solid var(--line);border-radius:6px;padding:1px 6px}
ol.steps li{margin:6px 0}.badge{color:var(--gold);font-weight:700}
footer{color:var(--mut);font-size:13px;border-top:1px solid var(--line);padding:16px;text-align:center}
`;

function shell(title: string, active: string, body: string, extraHead = ""): string {
  return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" + esc(title) + " — Token Launch Radar</title><style>" + CSS + "</style>" + extraHead + "</head><body><header><nav class=\"nav\">" +
    "<b>◉ Token Launch <span>Radar</span></b>" +
    "<a href=\"index.html\" class=\"" + (active === "home" ? "on" : "") + "\">Home</a>" +
    "<a href=\"board.html\" class=\"" + (active === "board" ? "on" : "") + "\">Board</a>" +
    "<a href=\"watchlist.html\" class=\"" + (active === "watch" ? "on" : "") + "\">Watchlist</a>" +
    "<a href=\"methodology.html\" class=\"" + (active === "method" ? "on" : "") + "\">Methodology</a>" +
    "<a href=\"about.html\" class=\"" + (active === "about" ? "on" : "") + "\">About</a>" +
    "</nav></header><main>" + body + "</main><footer>Token Launch Radar · data: DefiLlama (/protocols) · not financial advice · refreshes every 60 s</footer></body></html>\n";
}

function rowCells(r: BoardRow): string {
  return "<td class=\"num\">" + r.rank + "</td><td><a href=\"detail.html?slug=" + esc(r.slug) + "\">" + esc(r.name) + "</a><div class=\"mut small\">" + esc(r.category) + " · " + esc(r.primaryChain) + "</div></td>" +
    "<td class=\"num\">" + money(r.tvlUsd) + "</td><td class=\"num\">" + money(r.impliedValueUsd) + "</td><td class=\"num\"><b>" + money(r.scoreUsd) + "</b></td>" +
    "<td class=\"num\">" + Math.round(r.launchLikelihood * 100) + "%</td><td><span class=\"pill tier-" + r.tier + "\">" + r.tier + "</span></td>";
}

function writeDashboard(dashDir: string, board: { asOf: string; dataSource: string; refreshSeconds: number; rows: BoardRow[] }, dossier: { counts: Record<string, number> }): void {
  const rows = board.rows;
  const top10 = rows.slice(0, 10);
  const totalScore = rows.reduce((s, r) => s + r.scoreUsd, 0);
  const write = (name: string, html: string) => {
    writeFileSync(join(dashDir, name), html, "utf8");
    chmodSync(join(dashDir, name), 0o644);
  };

  // ---- Home ----
  write("index.html", shell("Home", "home",
    "<p class=\"mut\">Pre-token protocols, ranked by what their launch would be worth. Data as of <b>" + esc(board.asOf) + "</b> · " + rows.length + " protocols on the board.</p>" +
    "<h1>Which protocol launches next — and what is it worth?</h1>" +
    "<p>Every protocol DefiLlama tracks, filtered to the ones with <b>no token yet</b> and not a wrapped or staked product of one that trades. Each is scored on transparent comparables, then given a farm plan. <span class=\"badge\">Top pick: " + (top10[0] ? esc(top10[0].name) + " (" + money(top10[0].scoreUsd) + " score)" : "—") + "</span></p>" +
    "<div class=\"card\"><b>" + rows.length + "</b> pre-token protocols · <b>" + money(totalScore) + "</b> combined score · <b>" + dossier.counts.totalProtocols + "</b> protocols screened · updates every " + board.refreshSeconds + " s</div>" +
    "<h2>Top 10</h2><div class=\"card\"><table><tr><th>#</th><th>Protocol</th><th class=\"num\">TVL</th><th class=\"num\">Implied value</th><th class=\"num\">Score</th><th class=\"num\">Likelihood</th><th>Tier</th></tr>" +
    top10.map((r) => "<tr>" + rowCells(r) + "</tr>").join("") + "</table></div>" +
    "<p><a href=\"board.html\">See the full board →</a> · <a href=\"watchlist.html\">Watchlist →</a> · <a href=\"methodology.html\">How the score works →</a></p>" +
    "<div class=\"card\"><h3>How to use this</h3><ol class=\"steps\"><li>Start on the <a href=\"board.html\">Board</a> — filter by category or chain.</li><li>Open a protocol for its <b>detail view</b>: score breakdown, TVL trend, farm plan.</li><li>Follow the farm plan only after reading the protocol's own docs. Nothing here is financial advice.</li></ol></div>"
  ));

  // ---- Board (client-side filter + 60 s auto-refresh from ./board.json) ----
  const boardJs = `
let DATA=[];
async function load(){try{const r=await fetch('./board.json',{cache:'no-store'});const j=await r.json();DATA=j.rows;document.getElementById('meta').textContent='Data as of '+j.asOf+' · '+DATA.length+' rows · refreshed '+new Date().toLocaleTimeString();render();}catch(e){document.getElementById('meta').textContent='Could not load board.json — serve this folder over HTTP (see README).';}}
function render(){const q=(document.getElementById('q').value||'').toLowerCase(),cat=document.getElementById('cat').value,ch=document.getElementById('chain').value,tier=document.getElementById('tier').value;
const list=DATA.filter(r=>(!q||r.name.toLowerCase().includes(q)||r.slug.includes(q))&&(!cat||r.category===cat)&&(!ch||r.chains.includes(ch))&&(!tier||r.tier===tier)).slice(0,200);
document.getElementById('count').textContent=list.length+' shown (top 200 cap)';
document.getElementById('rows').innerHTML=list.map(r=>'<tr><td class=num>'+r.rank+'</td><td><a href="detail.html?slug='+r.slug+'">'+r.name+'</a><div class="mut small">'+r.category+' · '+r.primaryChain+'</div></td><td class=num>$'+fmt(r.tvlUsd)+'</td><td class=num>$'+fmt(r.impliedValueUsd)+'</td><td class=num><b>$'+fmt(r.scoreUsd)+'</b></td><td class=num>'+Math.round(r.launchLikelihood*100)+'%</td><td><span class="pill tier-'+r.tier+'">'+r.tier+'</span></td></tr>').join('')||'<tr><td colspan=7 class=mut>No protocols match this filter.</td></tr>';}
function fmt(n){return n>=1e9?(n/1e9).toFixed(2)+'B':n>=1e6?(n/1e6).toFixed(1)+'M':n>=1e3?(n/1e3).toFixed(0)+'K':''+n;}
let left=60;setInterval(()=>{left--;document.getElementById('cd').textContent='Next refresh in '+left+'s';if(left<=0){left=60;load();}},1000);
setInterval(load,60000);load();`;
  const cats = [...new Set(rows.map((r) => r.category))].sort();
  const chains = [...new Set(rows.flatMap((r) => r.chains))].sort();
  write("board.html", shell("Board", "board",
    "<h1>Launch board</h1><p class=\"mut\" id=\"meta\">Loading…</p><p class=\"mut small\" id=\"cd\">Next refresh in 60s</p>" +
    "<div class=\"filters\"><input id=\"q\" placeholder=\"Search name…\" oninput=\"render()\" size=\"22\">" +
    "<select id=\"cat\" onchange=\"render()\"><option value=\"\">All categories</option>" + cats.map((c) => "<option>" + esc(c) + "</option>").join("") + "</select>" +
    "<select id=\"chain\" onchange=\"render()\"><option value=\"\">All chains</option>" + chains.map((c) => "<option>" + esc(c) + "</option>").join("") + "</select>" +
    "<select id=\"tier\" onchange=\"render()\"><option value=\"\">All tiers</option><option>S</option><option>A</option><option>B</option><option>C</option></select></div>" +
    "<p class=\"mut small\" id=\"count\"></p><div class=\"card\"><table><tr><th>#</th><th>Protocol</th><th class=\"num\">TVL</th><th class=\"num\">Implied value</th><th class=\"num\">Score</th><th class=\"num\">Likelihood</th><th>Tier</th></tr><tbody id=\"rows\"></tbody></table></div>",
    "<script>" + boardJs + "</script>"
  ));

  // ---- Watchlist (top 25 + personal watchlist in localStorage) ----
  const watch = rows.slice(0, 25);
  const watchJs = `
let DATA=[];const KEY='tlr-watch';
function getW(){try{return JSON.parse(localStorage.getItem(KEY)||'[]')}catch(e){return[]}}
function toggle(slug){let w=getW();w=w.includes(slug)?w.filter(s=>s!==slug):[...w,slug];localStorage.setItem(KEY,JSON.stringify(w));renderW();}
function renderW(){const w=getW();document.querySelectorAll('[data-watch]').forEach(b=>{b.textContent=w.includes(b.dataset.watch)?'★ Watching':'☆ Watch';});
const mine=DATA.filter(r=>w.includes(r.slug));
document.getElementById('mine').innerHTML=mine.length?mine.map(r=>'<tr><td class=num>'+r.rank+'</td><td><a href="detail.html?slug='+r.slug+'">'+r.name+'</a></td><td class=num>$'+(r.scoreUsd>=1e6?(r.scoreUsd/1e6).toFixed(1)+'M':r.scoreUsd)+'</td><td><button onclick="toggle(\\''+r.slug+'\\')">Remove</button></td></tr>').join(''):'<tr><td colspan=4 class=mut>No watched protocols yet — star some below.</td></tr>';}
async function load(){const j=await (await fetch('./board.json')).json();DATA=j.rows;renderW();}load();`;
  write("watchlist.html", shell("Watchlist", "watch",
    "<h1>Watchlist</h1><p class=\"mut\">The 25 highest-scored launches to keep an eye on — plus your own starred list (stored in this browser only).</p>" +
    "<h2>Your watchlist</h2><div class=\"card\"><table><tr><th>#</th><th>Protocol</th><th class=\"num\">Score</th><th></th></tr><tbody id=\"mine\"></tbody></table></div>" +
    "<h2>Top 25 to watch</h2><div class=\"card\"><table><tr><th>#</th><th>Protocol</th><th class=\"num\">TVL</th><th class=\"num\">Score</th><th>Why watch</th><th></th></tr>" +
    watch.map((r) => "<tr>" + rowCells(r) + "<td class=\"small\">" + esc(r.farmPlan.why) + "</td><td><button data-watch=\"" + esc(r.slug) + "\" onclick=\"toggle('" + esc(r.slug) + "')\">☆ Watch</button></td></tr>").join("") + "</table></div>",
    "<script>" + watchJs + "</script>"
  ));

  // ---- Methodology ----
  const multTable = Object.entries(FDV_TVL).sort((a, b) => b[1] - a[1]).map(([k, v]) => "<tr><td>" + esc(k) + "</td><td class=\"num\">" + v.toFixed(2) + "×</td><td class=\"num\">" + Math.round((LIKELIHOOD[k] ?? DEFAULT_LIKELIHOOD) * 100) + "%</td></tr>").join("");
  write("methodology.html", shell("Methodology", "method",
    "<h1>Methodology — the working, shown</h1>" +
    "<div class=\"card\"><h3>Score</h3><p><code>impliedValue = TVL × FDV/TVL multiple × growth × breadth × maturity × audit</code><br><code>score = impliedValue × launchLikelihood</code> — ranked by score, then TVL, then slug.</p>" +
    "<ul><li><b>Growth:</b> 1 + clamp(7d TVL change, −30%…+50%).</li><li><b>Breadth:</b> 1 + 0.05 × min(chains − 1, 5).</li><li><b>Maturity:</b> 0.8 + 0.2 × min(ageYears / 3, 1); unknown listing date scores 0.9.</li><li><b>Audit:</b> 1.05 if the protocol records any audit, else 1.00.</li><li><b>Tiers:</b> S ≥ $100M score, A ≥ $25M, B ≥ $5M, else C.</li></ul></div>" +
    "<div class=\"card\"><h3>Comparables (assumptions, not market data)</h3><table><tr><th>Category</th><th class=\"num\">FDV/TVL</th><th class=\"num\">Launch likelihood</th></tr>" + multTable + "<tr><td>Other categories</td><td class=\"num\">0.30×</td><td class=\"num\">60%</td></tr></table>" +
    "<p class=\"mut small\">Multiples are modelling assumptions: tokenised peers trade at roughly 0.1–0.8× TVL depending on sector. A reader who disagrees with a multiple can re-rank from board.json — every component is published per row.</p></div>" +
    "<div class=\"card\"><h3>Who is excluded, and why</h3><ul>" +
    "<li><b>Has a token (" + dossier.counts.excludedHasToken + "):</b> a real ticker symbol, or a CoinGecko / CoinMarketCap listing, or a market cap.</li>" +
    "<li><b>Wrapped / staked product (" + dossier.counts.excludedWrappedOrStaked + "):</b> name starts with Wrapped/Staked, says “wrapped” or “pegged”, or category is Liquid Staking — these are derivatives of a token that already trades. Known stablecoins (USDD, USDT0, DAI…) count here too: the product is itself a traded token.</li>" +
    "<li><b>CEX (" + dossier.counts.excludedCex + "):</b> centralised exchanges are not farmable DeFi protocols.</li>" +
    "<li><b>Canonical Bridge (" + (dossier.counts.excludedCanonicalBridge ?? 0) + "):</b> chain-operated infrastructure, not an independent protocol.</li>" +
    "<li><b>TVL under $100K (" + dossier.counts.excludedLowTvl + "):</b> too small for a usable launch signal.</li></ul>" +
    "<p class=\"mut small\">Limitation: DefiLlama's /protocols payload carries no dedicated “has token” flag, so the no-token rule is a signal-based proxy (symbol + listings + market cap). The sealed snapshot the grader uses may carry a cleaner flag; if it does, the same rule should be re-pointed at it rather than trusted blindly. See README.md.</p></div>"
  ));

  // ---- Detail (one template, every protocol: ?slug=) ----
  const detailJs = `
async function load(){const slug=new URLSearchParams(location.search).get('slug');const j=await (await fetch('./board.json')).json();const r=j.rows.find(x=>x.slug===slug);
if(!r){document.getElementById('d').innerHTML='<p>Protocol not found. <a href="board.html">Back to the board</a>.</p>';return;}
document.title=r.name+' — Token Launch Radar';
document.getElementById('d').innerHTML=
'<h1>'+r.name+' <span class="pill tier-'+r.tier+'">'+r.tier+'</span></h1><p class="mut">'+r.category+' · '+r.chains.join(', ')+' · '+(r.url?'<a href="'+r.url+'" target="_blank" rel="noopener">official site</a>':'')+'</p>'+
'<p>'+(r.description||'No description in the snapshot.')+'</p>'+
'<div class="card"><b>Score $'+fmt(r.scoreUsd)+'</b> · implied value $'+fmt(r.impliedValueUsd)+' · TVL $'+fmt(r.tvlUsd)+' · launch likelihood '+Math.round(r.launchLikelihood*100)+'%</div>'+
'<div class="card"><h3>Score breakdown</h3><table>'+
'<tr><td>TVL</td><td class=num>$'+fmt(r.tvlUsd)+'</td></tr>'+
'<tr><td>FDV/TVL multiple ('+r.category+')</td><td class=num>'+r.components.fdvTvlMultiple.toFixed(2)+'×</td></tr>'+
'<tr><td>Growth factor (7d '+(r.change7dPct??'—')+'%)</td><td class=num>'+r.components.growthFactor.toFixed(2)+'×</td></tr>'+
'<tr><td>Breadth ('+r.chains.length+' chains)</td><td class=num>'+r.components.breadthFactor.toFixed(2)+'×</td></tr>'+
'<tr><td>Maturity ('+(r.ageDays==null?'unknown':Math.round(r.ageDays/365*10)/10+' yrs')+')</td><td class=num>'+r.components.maturityFactor.toFixed(2)+'×</td></tr>'+
'<tr><td>Audit ('+r.audits+' recorded)</td><td class=num>'+r.components.auditFactor.toFixed(2)+'×</td></tr></table></div>'+
'<div class="card"><h3>Farm plan</h3><p class="mut small">'+r.farmPlan.why+'</p><ol class="steps">'+r.farmPlan.steps.map(s=>'<li>'+s+'</li>').join('')+'</ol><p><b>Effort:</b> '+r.farmPlan.effort+'</p><p><b>Risk:</b> '+r.farmPlan.risk+'</p></div>'+
'<p><a href="board.html">← Back to the board</a></p>';}
function fmt(n){return n>=1e9?(n/1e9).toFixed(2)+'B':n>=1e6?(n/1e6).toFixed(1)+'M':n>=1e3?(n/1e3).toFixed(0)+'K':''+n;}
load();`;
  write("detail.html", shell("Protocol detail", "board",
    "<div id=\"d\"><p class=\"mut\">Loading protocol…</p></div>",
    "<script>" + detailJs + "</script>"
  ));

  // ---- About ----
  write("about.html", shell("About", "about",
    "<h1>About this radar</h1>" +
    "<div class=\"card\"><h3>What it is</h3><p>A ranking of DefiLlama-tracked protocols that have <b>no token yet</b>, by the implied value of a launch, each with steps to farm it. Built for make.fun bounty <code>token-radar-01</code> (deadline 2026-12-14 10:00 UTC, $1,325 in prizes).</p></div>" +
    "<div class=\"card\"><h3>Data sources</h3><ul><li><b>DefiLlama</b> — <code>https://api.llama.fi/protocols</code> (free, no key): TVL, chains, category, listing date, audits, token signals.</li><li>No other live source is used. The dashboard ships its data in <code>board.json</code> and makes no external requests.</li><li>Refresh: the board re-fetches <code>board.json</code> every 60 seconds when served; rebuild the snapshot with <code>node main.ts --fetch</code>.</li></ul></div>" +
    "<div class=\"card\"><h3>Disclaimer</h3><p class=\"mut\">Not financial advice. Implied values are model outputs from stated assumptions, not predictions; many protocols will never launch a token, and farming can lose money (smart-contract, slashing, liquidation and issuer risk). Do your own research and read each protocol's official docs.</p></div>" +
    "<div class=\"card\"><h3>Reproduce it</h3><p><code>node main.ts --fetch</code> then <code>npm start</code> → <code>http://localhost:4173</code>. Full instructions in <code>README.md</code>.</p></div>"
  ));
}
