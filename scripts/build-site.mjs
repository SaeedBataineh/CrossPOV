// Builds the public website into dist/ after `vite build`, for crosspov.com only.
//
// dist/ is also what the Windows app ships (tauri.conf.json: frontendDist), so
// this runs only in Cloudflare's builds (WORKERS_CI is set there) or when asked
// for with CROSSPOV_SITE=1. Everywhere else it does nothing.
//
// Result: the Next.js site (web/) at /, /get, /privacy and the 404 page, and the
// app's own UI (the demo Riot reviews) moved to /demo.
import { cpSync, existsSync, renameSync } from "node:fs";
import { execSync } from "node:child_process";

if (!process.env.WORKERS_CI && process.env.CROSSPOV_SITE !== "1") {
  console.log("build-site: skipped (not a website build)");
  process.exit(0);
}

const run = (cmd) => execSync(cmd, { stdio: "inherit" });

// 1. The app UI from `vite build` becomes the demo page.
if (!existsSync("dist/index.html")) throw new Error("build-site: run vite build first");
renameSync("dist/index.html", "dist/demo.html");

// 2. Build the website (its own dependencies, then a static export to web/out).
run("npm --prefix web ci --no-audit --no-fund");
run("npm --prefix web run build");

// 3. Lay it over dist/. Its files (index.html, get.html, privacy.html, 404.html,
//    _next/) don't clash with the app's (demo.html, assets/).
cpSync("web/out", "dist", { recursive: true });
console.log("build-site: website in dist/, app UI at /demo");
