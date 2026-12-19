// Bundles the standalone phone app into android/assets (index.html, app.js, app.css).
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "android", "assets");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  absWorkingDir: root,
  entryPoints: [path.join(root, "mobile/src/main.tsx")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["chrome90"],
  outfile: path.join(outDir, "app.js"),
  minify: true,
  legalComments: "none",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".css": "css" },
  logLevel: "info",
});

cpSync(path.join(root, "mobile/src/index.html"), path.join(outDir, "index.html"));
console.log("mobile app bundled into", outDir);
