// Pack the JS launcher and tested platform binaries as separate npm packages.
// Does not publish or read any registry credentials.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const version = process.argv[2]?.replace(/^v/, "");
const output = path.resolve(process.argv[3] ?? root);
const mode = process.argv[4] ?? "--all";
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
if (!version || !semver.test(version))
  throw new Error("Expected a version or tag such as v0.2.0-fork.6");

const platforms = [
  ["darwin", "arm64", "oxvelte"],
  ["linux", "arm64", "oxvelte"],
  ["linux", "x64", "oxvelte"],
  ["win32", "x64", "oxvelte.exe"],
];
// ELF e_machine and display name of each Linux architecture above.
const linuxMachines = { arm64: [183, "ARM64"], x64: [62, "x64"] };
const registry = "https://depot.cntt.app/npm/";
const repository = {
  type: "git",
  url: "https://github.com/bronystylecrazy/oxvelte.git",
};
const common = {
  version,
  repository,
  license: "MIT",
  publishConfig: { registry, access: "restricted" },
};
const packageName = (platform, arch) => "@connected/oxvelte-" + platform + "-" + arch;
fs.mkdirSync(output, { recursive: true });

function pack(manifest, files) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "oxvelte-depot-pack-"));
  try {
    for (const [source, file, executable] of files) {
      const dest = path.join(stage, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(source, dest);
      if (executable) fs.chmodSync(dest, 0o755);
    }
    fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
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
}

function validateBinary(source, platform, arch) {
  const binary = fs.readFileSync(source);
  if (binary.length < 1024) throw new Error("Missing or invalid binary: " + source);
  if (platform === "linux") {
    const [machine, label] = linuxMachines[arch];
    if (
      binary.readUInt32BE(0) !== 0x7f454c46 ||
      binary[4] !== 2 ||
      binary[5] !== 1 ||
      binary.readUInt16LE(18) !== machine
    )
      throw new Error("Expected a Linux " + label + " ELF binary: " + source);
  }
  if (
    platform === "darwin" &&
    (binary.readUInt32LE(0) !== 0xfeedfacf || binary.readUInt32LE(4) !== 0x0100000c)
  )
    throw new Error("Expected a macOS ARM64 Mach-O binary: " + source);
  if (platform === "win32") {
    const pe = binary.readUInt32LE(0x3c);
    if (
      binary.readUInt16LE(0) !== 0x5a4d ||
      pe > binary.length - 26 ||
      binary.readUInt32LE(pe) !== 0x00004550 ||
      binary.readUInt16LE(pe + 4) !== 0x8664 ||
      binary.readUInt16LE(pe + 24) !== 0x20b
    )
      throw new Error("Expected a Windows x64 PE32+ executable: " + source);
  }
}

function packPlatform(platform, arch, executable) {
  const source = path.join(root, "bin", platform + "-" + arch, executable);
  validateBinary(source, platform, arch);
  const manifest = {
    ...common,
    name: packageName(platform, arch),
    description: "Prebuilt oxvelte binary for " + platform + " " + arch,
    os: [platform],
    cpu: [arch],
    files: [executable, "THIRD_PARTY_NOTICES"],
  };
  pack(manifest, [
    [source, executable, true],
    [path.join(root, "THIRD_PARTY_NOTICES"), "THIRD_PARTY_NOTICES"],
  ]);
}

function packMain() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  Object.assign(manifest, common, {
    name: "@connected/oxvelte",
    description: "Internal Svelte lint tool with platform-specific native binaries.",
    optionalDependencies: Object.fromEntries(
      platforms.map(([platform, arch]) => [packageName(platform, arch), version]),
    ),
  });
  delete manifest.private;
  delete manifest.scripts;
  delete manifest.devDependencies;
  manifest.files = manifest.files.filter((file) => file !== "bin/");
  const files = manifest.files.map((file) => {
    const source = path.resolve(root, file);
    if (!source.startsWith(root + path.sep) || !fs.statSync(source).isFile())
      throw new Error("Invalid package file: " + file);
    return [source, file];
  });
  pack(manifest, files);
}

if (mode === "--all") {
  // Binaries first, launcher last; no launcher is released without its binaries.
  for (const platform of platforms) packPlatform(...platform);
  packMain();
} else if (mode === "--main-only") {
  packMain();
} else {
  const target = platforms.find(
    ([platform, arch]) => mode === "--platform=" + platform + "-" + arch,
  );
  if (!target) throw new Error("Unknown packaging mode: " + mode);
  packPlatform(...target);
}
