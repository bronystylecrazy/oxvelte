// Publish immutable packages in dependency order. A partially completed release
// can be retried with the same archived tarballs; version collisions fail closed.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

const version = process.argv[2];
const dir = path.resolve(process.argv[3] ?? ".");
const registry = "https://depot.cntt.app/npm/";
if (
  !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
    version ?? "",
  )
)
  throw new Error("Invalid release version");
if (!process.env.NODE_AUTH_TOKEN) throw new Error("Missing DEPOT_NPM_TOKEN repository secret");

for (const suffix of ["darwin-arm64", "linux-arm64", "linux-x64", "win32-x64", ""]) {
  const name = "@connected/oxvelte" + (suffix ? "-" + suffix : "");
  const archive = path.join(dir, name.replace("@", "").replace("/", "-") + "-" + version + ".tgz");
  const expected =
    "sha512-" + createHash("sha512").update(fs.readFileSync(archive)).digest("base64");
  const spec = name + "@" + version;
  const view = spawnSync(
    "npm",
    ["view", spec, "dist.integrity", "--json", "--registry=" + registry],
    { encoding: "utf8" },
  );
  if (view.status === 0 && view.stdout.trim()) {
    const remote = JSON.parse(view.stdout);
    if (remote !== expected)
      throw new Error("Version already exists with different bytes: " + spec);
    console.log("Already published, integrity verified: " + spec);
    continue;
  }
  if (view.status !== 0 && !/\bE404\b/.test(view.stderr))
    throw new Error("Failed to check version for " + spec + ": " + view.stderr);
  const publish = spawnSync(
    "npm",
    [
      "publish",
      archive,
      "--registry=" + registry,
      "--access",
      "restricted",
      "--tag",
      "latest",
      "--ignore-scripts",
    ],
    { stdio: "inherit" },
  );
  if (publish.status !== 0) throw new Error("Failed to publish " + spec);
}
