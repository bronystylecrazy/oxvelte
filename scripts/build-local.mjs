import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("..", import.meta.url));
const run = spawnSync("cargo", ["build", "--locked", "--release"], { cwd: root, stdio: "inherit" });
if (run.status !== 0) process.exit(run.status ?? 1);
const metadata = spawnSync("cargo", ["metadata", "--no-deps", "--format-version=1"], {
  cwd: root,
  encoding: "utf8",
});
if (metadata.status !== 0) throw new Error(metadata.stderr);
const target = JSON.parse(metadata.stdout).target_directory;
const exe = process.platform === "win32" ? "oxvelte.exe" : "oxvelte";
const output = path.join(root, "bin", process.platform + "-" + process.arch, exe);
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.copyFileSync(path.join(target, "release", exe), output);
fs.chmodSync(output, 0o755);
console.log("Native binary staged at " + output);
