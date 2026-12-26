import { mkdtemp } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const root = await mkdtemp("/tmp/opencode/linklet-package-");
const packDestination = resolve(process.env.LINKLET_PACK_DESTINATION ?? root);
const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", packDestination], { encoding: "utf8" })) as
  { filename: string; files: { path: string }[] }[];
if (packed[0].files.some(file => file.path.startsWith("test/"))) throw new Error("Test-only RPC harness must not ship.");
for (const path of ["README.md", "LICENSE", "dist/index.js", "dist/index.d.ts", "docs/tool-reference.md"])
  if (!packed[0].files.some(file => file.path === path)) throw new Error(`Missing release file: ${path}`);
for (const path of ["DOGFOODING.md", "VALIDATION.md"])
  if (packed[0].files.some(file => file.path === path)) throw new Error(`Local report must not ship: ${path}`);
const tarball = resolve(packDestination, packed[0].filename);
execFileSync("npm", ["install", "--prefix", root, "--ignore-scripts", tarball], { stdio: "inherit" });
const requireFromInstall = createRequire(resolve(root, "package.json"));
execFileSync(process.execPath, ["--import", "tsx", "test/host-smoke.ts"], { stdio: "inherit", env: {
  ...process.env, LINKLET_VALIDATION_ENTRY: requireFromInstall.resolve("opencode-linklet"),
} });
console.log(`Installed-package validation passed. Tarball: ${tarball}`);
