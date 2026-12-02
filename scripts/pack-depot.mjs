// Repackage tested multi-platform binaries for the internal npm registry.
// This script does not publish and does not read any registry credential.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const version = process.argv[2]?.replace(/^v/, "");
const output = path.resolve(process.argv[3] ?? root);
const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
if (!version || !semver.test(version))
  throw new Error("Expected a version or tag such as v0.2.0-fork.5");

const stage = fs.mkdtempSync(path.join(os.tmpdir(), "oxvelte-depot-pack-"));
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  manifest.name = "@connected/oxvelte";
  manifest.version = version;
  manifest.description = "Internal Svelte lint tool, built from the personal oxvelte fork.";
  manifest.repository = {
    type: "git",
    url: "https://github.com/bronystylecrazy/oxvelte.git",
  };
  manifest.publishConfig = {
    registry: "https://depot.cntt.app/npm/",
    access: "restricted",
  };
  // The archive is prebuilt; never run install scripts or require Rust at install.
  delete manifest.private;
  delete manifest.scripts;
  delete manifest.devDependencies;
  for (const file of manifest.files) {
    if (file === "bin/") continue;
    const source = path.resolve(root, file);
    if (!source.startsWith(root + path.sep) || !fs.statSync(source).isFile())
      throw new Error("Invalid package file: " + file);
    const destination = path.join(stage, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
  for (const [platform, executable] of [
    ["darwin-arm64", "oxvelte"],
    ["linux-x64", "oxvelte"],
    ["win32-x64", "oxvelte.exe"],
  ]) {
    const file = path.join("bin", platform, executable);
    const source = path.join(root, file);
    const binary = fs.readFileSync(source);
    if (binary.length < 1024) throw new Error("Missing or invalid binary: " + file);
    if (
      platform === "linux-x64" &&
      (binary.readUInt32BE(0) !== 0x7f454c46 || binary[4] !== 2 || binary.readUInt16LE(18) !== 62)
    )
      throw new Error("Expected a Linux x64 ELF binary: " + file);
    if (
      platform === "darwin-arm64" &&
      (binary.readUInt32LE(0) !== 0xfeedfacf || binary.readUInt32LE(4) !== 0x0100000c)
    )
      throw new Error("Expected a macOS ARM64 Mach-O binary: " + file);
    if (platform === "win32-x64") {
      const pe = binary.readUInt32LE(0x3c);
      if (
        binary.readUInt16LE(0) !== 0x5a4d ||
        pe > binary.length - 26 ||
        binary.readUInt32LE(pe) !== 0x00004550 ||
        binary.readUInt16LE(pe + 4) !== 0x8664 ||
        binary.readUInt16LE(pe + 24) !== 0x20b
      )
        throw new Error("Expected a Windows x64 PE32+ executable: " + file);
    }
    const destination = path.join(stage, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, 0o755);
  }
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.mkdirSync(output, { recursive: true });
  const result = spawnSync(
    "npm",
    ["pack", "--ignore-scripts", "--json", "--pack-destination", output],
    { cwd: stage, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(result.stderr || "npm pack failed");
  const packed = JSON.parse(result.stdout)[0];
  console.log(path.join(output, packed.filename));
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
