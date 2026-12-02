import fs from "node:fs";
import path from "node:path";
import { minimatch } from "minimatch";

const normalize = (file) => file.split(path.sep).join("/");
const matches = (file, pattern) =>
  minimatch(file, pattern, { dot: true, matchBase: !pattern.includes("/") });

export function severity(entry, fallback = "off") {
  if (entry === undefined) return fallback;
  const value = Array.isArray(entry) ? entry[0] : entry;
  if (value === 0 || value === "off") return "off";
  if (value === 1 || value === "warn" || value === "warning") return "warning";
  if (value === 2 || value === "error") return "error";
  throw new Error("Invalid rule severity: " + value);
}

export function readConfig(cwd, configPath) {
  const file = path.resolve(cwd, configPath ?? "oxvelte.config.json");
  if (!configPath && !fs.existsSync(file)) return { root: cwd, config: {} };
  return { root: path.dirname(file), config: JSON.parse(fs.readFileSync(file, "utf8")) };
}

export function effectiveConfig(config, file, root) {
  const relative = normalize(path.relative(root, file));
  const rules = { ...config.rules };
  for (const override of config.overrides ?? []) {
    if (
      (override.files ?? []).some((pattern) => matches(relative, pattern)) &&
      !(override.excludedFiles ?? []).some((pattern) => matches(relative, pattern))
    ) {
      Object.assign(rules, override.rules);
    }
  }
  return { rules, settings: config.settings, customRules: config.customRules };
}

export function collectFiles(paths, root, config) {
  const files = new Set();
  const builtin = new Set([
    "node_modules",
    ".git",
    ".svelte-kit",
    "build",
    "dist",
    "coverage",
    "storybook-static",
  ]);
  function walk(file) {
    const rel = normalize(path.relative(root, file));
    // Ignore patterns are relative to the config directory; negation is supported.
    let ignored = false;
    for (const pattern of config.ignorePatterns ?? []) {
      const negated = pattern.startsWith("!");
      const glob = negated ? pattern.slice(1) : pattern;
      if (matches(rel, glob) || matches(rel + "/", glob)) ignored = !negated;
    }
    if (ignored) return;
    const stat = fs.statSync(file);
    if (stat.isDirectory()) {
      if (builtin.has(path.basename(file))) return;
      for (const item of fs.readdirSync(file, { withFileTypes: true })) {
        if (!item.isSymbolicLink()) walk(path.join(file, item.name));
      }
    } else if (/\.svelte(?:\.[jt]s)?$/.test(file)) {
      files.add(fs.realpathSync(file));
    }
  }
  for (const input of paths) walk(path.resolve(input));
  return [...files].sort();
}
