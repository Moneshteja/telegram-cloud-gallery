// Builds the hosted web app into web-dist:
//   assets/                 static files (index.html, app.js, app.css, favicon.svg, robots.txt)
//   worker.mjs              Cloudflare Worker (login + Telegram API + storage)
//   site.manifest.json      manifest for Sites deploy
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "web-dist");
const assetsDir = path.join(outDir, "assets");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, "web/src/main.tsx")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome90", "safari15"],
  outfile: path.join(assetsDir, "app.js"),
  minify: true,
  legalComments: "none",
  jsx: "automatic",
  // CG_API_BASE: address of the sign-in server for a page hosted on another site (GitHub Pages).
  define: {
    "process.env.NODE_ENV": '"production"',
    __CG_API_BASE__: JSON.stringify(process.env.CG_API_BASE || ""),
  },
  loader: { ".css": "css" },
  logLevel: "info",
});

await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, "web/worker/index.mjs")],
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  outfile: path.join(outDir, "worker.mjs"),
  minify: false,
  legalComments: "none",
  logLevel: "info",
});

cpSync(path.join(root, "web/index.html"), path.join(assetsDir, "index.html"));
cpSync(path.join(root, "web/public/favicon.svg"), path.join(assetsDir, "favicon.svg"));
cpSync(path.join(root, "web/public/icon-192.png"), path.join(assetsDir, "icon-192.png"));
cpSync(path.join(root, "web/public/badge-96.png"), path.join(assetsDir, "badge-96.png"));
cpSync(path.join(root, "web/public/manifest.webmanifest"), path.join(assetsDir, "manifest.webmanifest"));
cpSync(path.join(root, "web/public/sw.js"), path.join(assetsDir, "sw.js"));
cpSync(path.join(root, "web/public/robots.txt"), path.join(assetsDir, "robots.txt"));

const manifest = {
  entrypoint: "worker.mjs",
  compatibilityDate: "2026-12-16",
  // Paths are relative to this manifest file (web-dist/).
  modules: [{ name: "worker.mjs", type: "esm", path: "worker.mjs" }],
  assetsDirectory: "assets",
  spa: true,
};

writeFileSync(path.join(outDir, "site.manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log("web app bundled into", outDir);
