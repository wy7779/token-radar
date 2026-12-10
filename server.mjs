// Zero-dependency static server for the built dashboard.
// Serves out/dashboard (or --dir) on --port (default 4173).
//   npm start              -> http://localhost:4173
//   node server.mjs --dir out/dashboard --port 4173
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, extname } from "node:path";

const args = process.argv.slice(2);
const get = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const dir = resolve(get("--dir", "out/dashboard"));
const port = Number(get("--port", process.env.PORT || "4173"));

const MIME = { ".html": "text/html; charset=utf-8", ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml" };

const server = createServer((req, res) => {
  const url = decodeURIComponent((req.url || "/").split("?")[0]);
  let path = join(dir, url === "/" ? "index.html" : url);
  if (!path.startsWith(dir)) { res.writeHead(403); res.end("forbidden"); return; }
  try {
    if (statSync(path).isDirectory()) path = join(path, "index.html");
    const body = readFileSync(path);
    res.writeHead(200, { "content-type": MIME[extname(path)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found: " + url);
  }
});

if (!existsSync(join(dir, "index.html")) && !existsSync(join(dir, "dashboard", "index.html"))) {
  console.error("dashboard not built yet in " + dir + " — run `node main.ts` first (or `npm run dev`).");
  process.exit(1);
}
server.listen(port, () => console.log("token-radar dashboard at http://localhost:" + port + " (serving " + dir + ")"));
