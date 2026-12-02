#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { collectFiles, effectiveConfig, readConfig } from "./config.mjs";
import { prepareCache } from "./cache.mjs";
import { createComponent, createProject, diagnostic, projectDependencies } from "./project.mjs";
import { typedDiagnostics } from "./typed.mjs";
import { compilerDiagnostics, suppressed, templateDiagnostics } from "./template.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? "oxvelte.exe" : "oxvelte";
const platform = process.platform + "-" + process.arch;
const localBinary = path.join(root, "bin", platform, exe);
function resolveNativeBinary() {
  if (process.env.OXVELTE_NATIVE !== undefined) return process.env.OXVELTE_NATIVE;
  if (fs.existsSync(localBinary)) return localBinary;
  try {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve("@connected/oxvelte-" + platform + "/package.json");
    return path.join(path.dirname(manifest), exe);
  } catch {
    return localBinary;
  }
}
const binary = resolveNativeBinary();

function help() {
  console.log(`oxvelte lint [paths...] [options]
  --config <file>         JSON configuration (supports overrides and ignorePatterns)
  --typed                 Run project-aware TypeScript rules
  --typed-only            Run only the typed rules
  --tsconfig <file>       TypeScript project for typed rules
  --compiler              Verify svelte-ignore using Svelte compiler
  --oxlint-config <file>  Project JS/TS rules on mapped virtual component expressions
  --components-only       Skip .svelte.ts/.svelte.js modules
  --fix                   Apply audited native fixes
  --all-rules             Enable all native rules not explicitly disabled
  --json                  Emit machine-readable diagnostics
  --quiet                 Show errors only
  --deny-warnings         Treat warnings as failures
  --cache                 Reuse diagnostics for an unchanged project (content hashed)
  --cache-location <dir>  Cache directory (default node_modules/.cache/oxvelte)
  --cache-dependency <p>  Additional external input to include in the cache key (repeatable)
  --cache-debug           Report cache hits/misses on stderr

Other commands (parse, rules, migrate, check) go directly to the native binary.
Build it locally using bun run build:native, or point OXVELTE_NATIVE at a binary.`);
}

function parseArgs(argv) {
  const options = { paths: [] };
  const valued = new Set([
    "config",
    "tsconfig",
    "oxlint-config",
    "cache-location",
    "cache-dependency",
  ]);
  const flags = new Set([
    "typed",
    "typed-only",
    "compiler",
    "components-only",
    "fix",
    "all-rules",
    "json",
    "quiet",
    "deny-warnings",
    "cache",
    "cache-debug",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      options.paths.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-q") {
      options.quiet = true;
      continue;
    }
    if (!a.startsWith("--")) {
      options.paths.push(a);
      continue;
    }
    const [key, ...rest] = a.slice(2).split("=");
    if (valued.has(key)) {
      const value = rest.length ? rest.join("=") : argv[++i];
      if (!value || value.startsWith("--")) throw new Error("Missing value for --" + key);
      if (key === "cache-dependency") (options[key] ??= []).push(value);
      else options[key] = value;
    } else if (flags.has(key) && !rest.length) options[key] = true;
    else throw new Error("Unknown option: " + a);
  }
  if (options["typed-only"]) options.typed = true;
  if (options["typed-only"] && options.fix)
    throw new Error("--typed-only cannot be used with --fix");
  if (!options.paths.length) options.paths.push("src");
  return options;
}

function nativeArgs(command, args, cwd, capture = false) {
  if (!fs.existsSync(binary))
    throw new Error(
      "Native binary unavailable: " +
        binary +
        ". Install the matching @connected/oxvelte-" +
        platform +
        " optional dependency, run bun run build:native, or set OXVELTE_NATIVE.",
    );
  const run = spawnSync(binary, [command, ...args], {
    cwd,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  return run;
}

function nativeDiagnostics(files, options, getConfig, cwd, configRoot) {
  const groups = new Map();
  for (const file of files) {
    const config = getConfig(file);
    if (options.typed) {
      config.rules["svelte/no-navigation-without-resolve"] = "off";
      config.rules["svelte/no-unused-props"] = "off";
    }
    if (config.customRules)
      config.customRules = config.customRules.map((p) => path.resolve(configRoot, p));
    // Group matching configuration so we keep native parallelism without
    // running a binary process per source file.
    const key = JSON.stringify(config);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oxvelte-native-"));
  const results = [];
  try {
    let index = 0;
    for (const [key, group] of groups) {
      const config = path.join(tmp, String(index++) + ".json");
      fs.writeFileSync(config, key);
      const flags = ["--json", "--config", config];
      if (options.fix) flags.push("--fix");
      if (options["all-rules"]) flags.push("--all-rules");
      const run = nativeArgs("lint", [...flags, ...group], cwd, true);
      if (![0, 1].includes(run.status)) throw new Error("Native linter failed: " + run.stderr);
      try {
        results.push(...JSON.parse(run.stdout));
      } catch {
        throw new Error("Invalid native linter output: " + run.stdout + " " + run.stderr);
      }
      if (run.stderr.trim()) process.stderr.write(run.stderr);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return results;
}

export function runLint(options, cwd = process.cwd()) {
  cwd = fs.realpathSync(cwd);
  const { root: configRoot, config } = readConfig(cwd, options.config);
  let files = collectFiles(
    options.paths.map((p) => path.resolve(cwd, p)),
    configRoot,
    config,
  );
  if (options["components-only"]) files = files.filter((f) => f.endsWith(".svelte"));
  if (!files.length) throw new Error("No Svelte files selected.");
  const cache = prepareCache(cwd, root, binary, files, options);
  if (cache?.hit) return cache.hit;
  let dependencies = [],
    missing = [];
  const getConfig = (file) => {
    const found = effectiveConfig(config, file, configRoot);
    if (options.typed) {
      for (const rule of ["svelte/no-navigation-without-resolve", "svelte/no-unused-props"])
        if (found.rules[rule] === undefined) found.rules[rule] = "error";
    }
    if (options.compiler && found.rules["svelte/no-unused-svelte-ignore"] === undefined)
      found.rules["svelte/no-unused-svelte-ignore"] = "error";
    return found;
  };
  let results = options["typed-only"]
    ? []
    : nativeDiagnostics(files, options, getConfig, cwd, configRoot);
  if (options.typed || options.compiler || options["oxlint-config"]) {
    const deps = projectDependencies(cwd);
    let components,
      failures = [];
    if (options.typed) {
      const project = createProject(cwd, files, deps, options.tsconfig, cache?.transforms);
      components = [...project.components.values()].filter((c) => files.includes(c.file));
      failures = project.failures;
      dependencies = [...project.dependencyFiles];
      missing = [...project.missingFiles];
      results.push(...typedDiagnostics(project, files, getConfig));
    } else {
      components = [];
      for (const file of files.filter((f) => f.endsWith(".svelte"))) {
        try {
          components.push(
            createComponent(file, fs.readFileSync(file, "utf8"), deps, cache?.transforms),
          );
        } catch (error) {
          failures.push({ file, error });
        }
      }
    }
    for (const failure of failures) {
      results.push(
        diagnostic(
          failure.file,
          fs.readFileSync(failure.file, "utf8"),
          0,
          0,
          "svelte/system",
          "Could not analyze component: " + failure.error.message,
          "error",
        ),
      );
    }
    if (options.compiler)
      results.push(...compilerDiagnostics(components, deps.compiler, getConfig));
    if (options["oxlint-config"])
      results.push(...templateDiagnostics(cwd, components, options["oxlint-config"]));
    if (!config.noInlineConfig) {
      const byPath = new Map(components.map((c) => [c.file, c]));
      results = results.filter(
        (d) => !byPath.has(d.file) || !suppressed(byPath.get(d.file), d.rule, d.line),
      );
    }
  }
  const seen = new Set();
  const diagnostics = results
    .sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.column - b.column ||
        a.rule.localeCompare(b.rule),
    )
    .filter((d) => {
      const key = JSON.stringify(d);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  // Do not cache tool/system failures; retry the failed analysis next time.
  if (!diagnostics.some((d) => d.rule === "svelte/system"))
    cache?.save(diagnostics, dependencies, missing);
  return diagnostics;
}

function main(argv) {
  const command = argv.shift();
  if (
    !command ||
    command === "--help" ||
    command === "-h" ||
    (command === "lint" && argv.includes("--help"))
  ) {
    help();
    return 0;
  }
  if (command !== "lint") return nativeArgs(command, argv, process.cwd()).status ?? 1;
  const options = parseArgs(argv);
  const results = runLint(options);
  const errors = results.filter((d) => d.severity === "error").length;
  const warnings = results.length - errors;
  const visible = options.quiet ? results.filter((d) => d.severity === "error") : results;
  if (options.json) console.log(JSON.stringify(visible, null, 2));
  else {
    for (const d of visible)
      console.error(
        path.relative(process.cwd(), d.file) +
          ":" +
          d.line +
          ":" +
          d.column +
          " " +
          d.severity +
          " " +
          d.rule +
          " " +
          d.message,
      );
    console.log(errors + " error(s), " + warnings + " warning(s)");
  }
  return errors || (options["deny-warnings"] && warnings) ? 1 : 0;
}

if (import.meta.main || process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error("oxvelte: " + error.message);
    process.exitCode = 2;
  }
}
