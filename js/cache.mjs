// Optional content-addressed, whole-run diagnostics cache. Typed diagnostics
// are cached as a project, never per file, because imported type changes can
// invalidate seemingly unchanged components.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const version = 2;
const ignoredDirectories = new Set([
  ".git",
  "node_modules",
  ".oxvelte-cache",
  ".cache",
  "build",
  "dist",
  "coverage",
  "storybook-static",
  "test-results",
  "playwright-report",
  ".output",
  ".vercel",
]);
const relevant =
  /(?:\.(?:svelte|[cm]?[jt]sx?|jsonc?|ya?ml|toml|lockb?|mts|cts)|(?:^|[/\\])(?:\.npmrc|\.gitignore|\.env(?:\.[^/\\]+)?))$/i;

function append(hash, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  hash.update(String(bytes.length) + ":");
  hash.update(bytes);
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

// Include the contents, not mtimes: unchanged timestamps must not make edited
// files look clean. Project inventory also catches newly created source files.
export function fingerprint(files) {
  const hash = createHash("sha256");
  for (const file of [...new Set(files)].sort()) {
    append(hash, file);
    try {
      const content = fs.readFileSync(file);
      append(hash, "present");
      append(hash, content);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      append(hash, "missing");
    }
  }
  return hash.digest("hex");
}

function walkInputs(root, output, cacheDir, allowAll = false) {
  if (!fs.existsSync(root)) return;
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, item.name);
    if (file === cacheDir) continue;
    if (item.isDirectory()) {
      if (!ignoredDirectories.has(item.name)) walkInputs(file, output, cacheDir, allowAll);
    } else if (item.isFile() && (allowAll || relevant.test(file))) output.add(file);
  }
}

function projectInputs(cwd, files, options, cacheDir) {
  const inputs = new Set(files);
  walkInputs(cwd, inputs, cacheDir);
  // SvelteKit 3 puts generated route types in node_modules/$app.
  // SvelteKit 2 puts its generated types in .svelte-kit, scanned above.
  const app = path.join(cwd, "node_modules", "$app");
  if (fs.existsSync(app)) walkInputs(fs.realpathSync(app), inputs, cacheDir, true);
  for (const name of ["config", "tsconfig", "oxlint-config"]) {
    if (options[name]) inputs.add(path.resolve(cwd, options[name]));
  }
  for (const extra of options["cache-dependency"] ?? []) {
    const file = path.resolve(cwd, extra);
    if (fs.existsSync(file) && fs.statSync(file).isDirectory())
      walkInputs(file, inputs, cacheDir, true);
    else inputs.add(file);
  }
  return inputs;
}

function runtimeInputs(cwd, root, binary, options) {
  const files = new Set([path.join(root, "package.json")]);
  for (const item of fs.readdirSync(path.join(root, "js"))) {
    if (item.endsWith(".mjs") && !item.endsWith(".test.mjs"))
      files.add(path.join(root, "js", item));
  }
  if (!options["typed-only"]) files.add(path.resolve(cwd, binary));
  const require = createRequire(path.join(cwd, "package.json"));
  if (options.typed || options.compiler || options["oxlint-config"]) {
    for (const module of [
      "svelte/compiler",
      "svelte/package.json",
      "typescript",
      "typescript/package.json",
      "svelte2tsx",
      "svelte2tsx/package.json",
    ]) {
      try {
        files.add(require.resolve(module));
      } catch {
        /* loader reports missing packages */
      }
    }
  }
  if (options["oxlint-config"]) {
    const oxlint =
      process.env.OXVELTE_OXLINT ??
      path.join(
        cwd,
        "node_modules",
        ".bin",
        process.platform === "win32" ? "oxlint.exe" : "oxlint",
      );
    files.add(path.resolve(cwd, oxlint));
    try {
      const config = JSON.parse(
        fs.readFileSync(path.resolve(cwd, options["oxlint-config"]), "utf8"),
      );
      for (const plugin of config.jsPlugins ?? []) {
        if (typeof plugin !== "string") continue;
        if (plugin.startsWith(".") || path.isAbsolute(plugin)) {
          files.add(path.resolve(cwd, plugin));
        } else {
          try {
            files.add(require.resolve(plugin));
          } catch {}
        }
      }
    } catch {
      /* template loader handles invalid config */
    }
  }
  return files;
}

// Group failed module-resolution paths by their first missing ancestor.
// Thousands of missing candidates often share one absent node_modules child.
export function groupMissing(paths) {
  const memo = new Map(),
    groups = new Map();
  function firstMissing(file) {
    if (memo.has(file)) return memo.get(file);
    if (fs.existsSync(file)) {
      memo.set(file, null);
      return null;
    }
    const parent = path.dirname(file);
    const first = parent === file ? file : (firstMissing(parent) ?? file);
    memo.set(file, first);
    return first;
  }
  for (const file of paths) {
    const absent = firstMissing(file);
    if (!absent) continue;
    const parent = path.dirname(absent);
    if (!groups.has(parent)) groups.set(parent, new Set());
    groups.get(parent).add(path.basename(absent));
  }
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([parent, names]) => [parent, [...names].sort()]);
}

export function missingChanged(groups) {
  for (const [parent, names] of groups) {
    // Compare directory entries, not directory mtimes.
    // Case folding on typical case-insensitive hosts only causes a conservative miss.
    const fold = (value) =>
      process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
    const entries = new Set(fs.readdirSync(parent).map(fold));
    if (names.some((name) => entries.has(fold(name)))) return true;
  }
  return false;
}

function transformStore(cacheDir, toolKey) {
  const directory = path.join(cacheDir, "transforms");
  let hits = 0,
    misses = 0;
  function location(file) {
    return path.join(directory, digest(file) + ".json");
  }
  function key(source) {
    return toolKey + ":" + digest(source);
  }
  return {
    get(file, source) {
      try {
        const entry = JSON.parse(fs.readFileSync(location(file), "utf8"));
        if (
          entry.key === key(source) &&
          typeof entry.code === "string" &&
          typeof entry.map === "string"
        ) {
          hits++;
          return { code: entry.code, map: entry.map };
        }
      } catch {}
      misses++;
      return null;
    },
    put(file, source, entry) {
      try {
        fs.mkdirSync(directory, { recursive: true });
        const destination = location(file),
          temporary =
            destination + "." + process.pid + "." + Math.random().toString(36).slice(2) + ".tmp";
        fs.writeFileSync(temporary, JSON.stringify({ key: key(source), ...entry }));
        fs.renameSync(temporary, destination);
      } catch {
        /* cache is optional; transformation was already successful */
      }
    },
    stats() {
      return { hits, misses };
    },
  };
}

export function prepareCache(cwd, root, binary, files, options) {
  if (!options.cache || options.fix) return null;
  const cacheDir = path.resolve(
    cwd,
    options["cache-location"] ??
      (fs.existsSync(path.join(cwd, "node_modules"))
        ? "node_modules/.cache/oxvelte"
        : ".oxvelte-cache"),
  );
  const request = {
    version,
    cwd,
    files,
    typed: !!options.typed,
    typedOnly: !!options["typed-only"],
    compiler: !!options.compiler,
    oxlintConfig: options["oxlint-config"],
    config: options.config,
    tsconfig: options.tsconfig,
    allRules: !!options["all-rules"],
    extra: options["cache-dependency"] ?? [],
    bun: process.versions.bun,
    node: process.versions.node,
    native: process.env.OXVELTE_NATIVE,
    oxlint: process.env.OXVELTE_OXLINT,
    nodeEnv: process.env.NODE_ENV,
  };
  const destination = path.join(cacheDir, digest(JSON.stringify(request)) + ".json");
  const inputFiles = () =>
    new Set([
      ...projectInputs(cwd, files, options, cacheDir),
      ...runtimeInputs(cwd, root, binary, options),
    ]);
  let inputs, base;
  try {
    inputs = inputFiles();
    base = fingerprint(inputs);
  } catch (error) {
    if (options["cache-debug"]) console.error("oxvelte: cache unavailable: " + error.message);
    return null; // Unreadable input cannot produce a cache hit.
  }
  let previous;
  try {
    previous = JSON.parse(fs.readFileSync(destination, "utf8"));
  } catch {}
  const debug = (text) => {
    if (options["cache-debug"]) console.error("oxvelte: " + text);
  };
  try {
    if (
      previous?.version === version &&
      previous.base === base &&
      Array.isArray(previous.dependencies) &&
      Array.isArray(previous.missingGroups) &&
      Array.isArray(previous.diagnostics) &&
      !missingChanged(previous.missingGroups) &&
      previous.dependencyHash === fingerprint(previous.dependencies)
    ) {
      debug("cache hit");
      return { hit: previous.diagnostics };
    }
  } catch {
    /* cache failure always falls back to real lint */
  }
  debug("cache miss");
  let transforms = null;
  try {
    if (options.typed || options.compiler || options["oxlint-config"])
      transforms = transformStore(
        cacheDir,
        fingerprint(runtimeInputs(cwd, root, binary, { "typed-only": true, typed: true })),
      );
  } catch {
    /* a cache problem must never stop real lint */
  }
  return {
    transforms,
    save(diagnostics, deps = [], missing = []) {
      try {
        // If the user edited a source while lint was running, do not publish
        // diagnostics as though they corresponded to the later source snapshot.
        const current = inputFiles();
        if (fingerprint(current) !== base) return;
        const dependencies = [...new Set(deps)].filter((file) => !current.has(file)).sort();
        const missingGroups = groupMissing(missing);
        const data = {
          version,
          base,
          dependencies,
          missingGroups,
          dependencyHash: fingerprint(dependencies),
          diagnostics,
        };
        if (transforms) {
          const stats = transforms.stats();
          debug("transforms: " + stats.hits + " reused, " + stats.misses + " generated");
        }
        fs.mkdirSync(cacheDir, { recursive: true });
        const temporary =
          destination + "." + process.pid + "." + Math.random().toString(36).slice(2) + ".tmp";
        fs.writeFileSync(temporary, JSON.stringify(data));
        fs.renameSync(temporary, destination);
      } catch (error) {
        debug("could not save cache: " + error.message);
      }
    },
  };
}
