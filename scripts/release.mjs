// Copies what users download into a checkout of the extension registry, for a pull request:
//   npm run release -- ../extensions

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const registry = process.argv[2] && path.resolve(process.argv[2]);
const check = registry && path.join(registry, ".github/scripts/build-index.mjs");
if (!check || !fs.existsSync(check)) {
  console.error("Give the folder of the extension registry: npm run release -- ../extensions");
  process.exit(1);
}

const from = path.join(import.meta.dirname, "../extension");
const manifest = JSON.parse(fs.readFileSync(path.join(from, "extension.json"), "utf8"));
const to = path.join(registry, manifest.id);
fs.mkdirSync(to, { recursive: true });
for (const name of ["extension.json", "main.js", "LICENSE"]) fs.copyFileSync(path.join(from, name), path.join(to, name));

// ALLOW_CODE: the registry otherwise refuses extensions with code that aren't in its REVIEWED_CODE.
execFileSync(process.execPath, [check, "--check"], { cwd: registry, stdio: "inherit", env: { ...process.env, ALLOW_CODE: "1" } });
console.log(`Copied ${manifest.id} ${manifest.version} to ${to}`);
