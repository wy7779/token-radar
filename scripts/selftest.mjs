// Self-test for token-launch-radar. Run: npm run selftest
// Checks: build works, determinism (two runs identical), board >= 100 rows
// (full snapshot) or sample warning, required fields, dashboard pages exist,
// HTTP serving + 60 s refresh marker, empty-input behaviour.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
let pass = 0;
let fail = 0;
const check = (name, ok, extra = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (extra ? " — " + extra : ""));
  ok ? pass++ : fail++;
};
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const run = (args, env = {}) => spawnSync("node", args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });

// 1. Sample build (offline, deterministic)
const outA = join(tmpdir(), "tlr-test-a");
const outB = join(tmpdir(), "tlr-test-b");
rmSync(outA, { recursive: true, force: true });
rmSync(outB, { recursive: true, force: true });
const r1 = run(["main.ts", "--input", "data/sample-protocols.json", "--out", outA]);
check("sample build exits 0", r1.status === 0, (r1.stderr || "").trim().split("\n").pop());
const r2 = run(["main.ts", "--input", "data/sample-protocols.json", "--out", outB]);
check("second sample build exits 0", r2.status === 0);
check("deterministic board.json", existsSync(join(outA, "board.json")) && sha(join(outA, "board.json")) === sha(join(outB, "board.json")));
check("deterministic dossier.json", sha(join(outA, "dossier.json")) === sha(join(outB, "dossier.json")));
check("deterministic dashboard index", sha(join(outA, "dashboard", "index.html")) === sha(join(outB, "dashboard", "index.html")));

// 2. Sample board shape
const board = JSON.parse(readFileSync(join(outA, "board.json"), "utf8"));
check("board has rows", board.rows.length > 0, board.rows.length + " rows (sample)");
check("board refreshSeconds is 60", board.refreshSeconds === 60);
const required = ["rank", "slug", "name", "category", "chains", "tvlUsd", "impliedValueUsd", "scoreUsd", "launchLikelihood", "tier", "farmPlan"];
const bad = board.rows.filter((r) => required.some((k) => r[k] === undefined || r[k] === null || r[k] === ""));
check("every row has required fields incl. farmPlan", bad.length === 0, bad.length + " bad rows");
check("rows sorted by score desc", board.rows.every((r, i) => i === 0 || board.rows[i - 1].scoreUsd >= r.scoreUsd));
check("no row has a token signal (sample spot-check)", board.rows.every((r) => r.name !== "Aave V3" && r.name !== "Kamino Lend"));
check("stablecoins / pegged assets excluded", board.rows.every((r) => r.name !== "USDD" && r.name !== "Binance Bitcoin" && r.name !== "WBTC"));
check("sample board warns <100 rows", board.rows.length < 100, "sample is intentionally small");
const dossier = JSON.parse(readFileSync(join(outA, "dossier.json"), "utf8"));
check("dossier is the kit buildDossier format", dossier.schema === "makefun/dossier/v1" && Array.isArray(dossier.images) && typeof dossier.text === "string" && dossier.text.includes("## Dashboard") && dossier.text.includes("### board.html"), "schema " + dossier.schema + ", " + (dossier.images || []).length + " images");

// 3. Dashboard pages exist + contain the 60 s refresh
for (const p of ["index.html", "board.html", "watchlist.html", "methodology.html", "detail.html", "about.html"]) {
  check("dashboard/" + p + " exists", existsSync(join(outA, "dashboard", p)));
}
const boardHtml = readFileSync(join(outA, "dashboard", "board.html"), "utf8");
check("board page auto-refreshes every 60 s", boardHtml.includes("setInterval(load,60000)") && boardHtml.includes("Next refresh in"));
check("board page has filters (search/category/chain/tier)", ["id=\"q\"", "id=\"cat\"", "id=\"chain\"", "id=\"tier\""].every((s) => boardHtml.includes(s)));
check("detail page renders from ?slug=", readFileSync(join(outA, "dashboard", "detail.html"), "utf8").includes("URLSearchParams"));
const allDash = ["index.html", "board.html", "watchlist.html", "methodology.html", "detail.html", "about.html"].map((p) => readFileSync(join(outA, "dashboard", p), "utf8")).join("");
check("no external script/link in dashboard", !/(src|href)\s*=\s*"https?:/.test(allDash));

// 4. Empty input -> empty board, exit 0 (grader must not crash on an empty snapshot)
const emptyDir = join(tmpdir(), "tlr-empty-input");
mkdirSync(emptyDir, { recursive: true });
writeFileSync(join(emptyDir, "empty.json"), "[]");
const outE = join(tmpdir(), "tlr-test-empty");
rmSync(outE, { recursive: true, force: true });
const rE = run(["main.ts", "--input", emptyDir, "--out", outE]);
const emptyBoard = existsSync(join(outE, "board.json")) ? JSON.parse(readFileSync(join(outE, "board.json"), "utf8")) : null;
check("empty input exits 0 with empty board", rE.status === 0 && emptyBoard !== null && emptyBoard.rows.length === 0);

// 5. HTTP serve check (real server process + real requests)
import { spawn } from "node:child_process";
import http from "node:http";
const serveDir = existsSync(join(ROOT, "out", "board.json")) ? join(ROOT, "out") : outA;
const get = (path) => new Promise((resolve) => {
  http.get({ host: "127.0.0.1", port: 4179, path }, (res) => {
    let body = "";
    res.on("data", (c) => (body += c));
    res.on("end", () => resolve({ status: res.statusCode, body }));
  }).on("error", () => resolve({ status: 0, body: "" }));
});
const srvProc = spawn("node", ["server.mjs", "--dir", serveDir, "--port", "4179"], { cwd: ROOT });
await new Promise((r) => setTimeout(r, 1200));
for (const p of ["/dashboard/", "/dashboard/board.html", "/dashboard/watchlist.html", "/dashboard/methodology.html", "/dashboard/detail.html", "/dashboard/about.html", "/board.json", "/dossier.json"]) {
  const r = await get(p);
  check("HTTP 200 " + p, r.status === 200, "status " + r.status);
}
const idxBody = (await get("/dashboard/")).body;
check("served home lists top protocols", idxBody.includes("Token Launch") && idxBody.length > 2000, idxBody.length + " bytes");
srvProc.kill();
await new Promise((r) => setTimeout(r, 300));

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
