import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { diagnostic } from "./project.mjs";
import { severity } from "./config.mjs";

const ruleMap = (rule) =>
  rule.replace(/^eslint\//, "").replace(/^@typescript-eslint\//, "typescript/");
function walk(node, visit, seen = new Set()) {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, seen);
    return;
  }
  if (typeof node.type === "string") visit(node);
  for (const [key, child] of Object.entries(node)) {
    if (!["loc", "parent", "metadata"].includes(key)) walk(child, visit, seen);
  }
}

const commentTypes = new Set(["Comment", "Line", "Block"]);
function comments(component) {
  const found = new Map();
  walk(component.ast, (node) => {
    if (commentTypes.has(node.type) && Number.isInteger(node.start)) found.set(node.start, node);
  });
  return [...found.values()].sort((a, b) => a.start - b.start);
}

// Keep existing suppression comments meaningful for diagnostics projected from
// the virtual file. The native Rust engine handles its own Svelte rules.
export function suppressed(component, rule, line) {
  const normalized = ruleMap(rule);
  let disabled = false;
  for (const node of comments(component)) {
    const text = node.data ?? node.value ?? "";
    const match = text.match(
      /(?:eslint|oxlint|oxvelte)-(disable-next-line|disable-line|disable|enable)\b([^\n]*?)(?:\s+--.*)?$/,
    );
    if (!match) continue;
    const commentLine = component.source.slice(0, node.end).split("\n").length;
    const names = match[2]
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(ruleMap);
    if (names.length && !names.includes(normalized)) continue;
    if (match[1] === "disable-next-line" && line === commentLine + 1) return true;
    if (match[1] === "disable-line" && line === commentLine) return true;
    if (commentLine <= line && match[1] === "disable") disabled = true;
    if (commentLine <= line && match[1] === "enable") disabled = false;
  }
  return disabled;
}

function replaceRange(source, start, end) {
  return (
    source.slice(0, start) + source.slice(start, end).replace(/[^\r\n]/g, " ") + source.slice(end)
  );
}

export function compilerDiagnostics(components, compiler, getConfig) {
  const result = [];
  const rule = "svelte/no-unused-svelte-ignore";
  for (const component of components) {
    const level = severity(getConfig(component.file).rules?.[rule]);
    if (level === "off" || !component.source.includes("svelte-ignore")) continue;
    const dirs = comments(component).flatMap((node) => {
      const raw = component.source.slice(node.start, node.end);
      const match = /svelte-ignore\s+([^\r\n(]*?)(?=\s*(?:-->|\*\/|\(|$))/u.exec(raw);
      if (!match) return [];
      const prefix = node.start + match.index;
      const groupStart = prefix + match[0].indexOf(match[1]);
      const codes = [...match[1].matchAll(/[A-Za-z][\w-]*/g)].map((m) => ({
        code: m[0],
        start: groupStart + m.index,
        end: groupStart + m.index + m[0].length,
      }));
      return codes.length ? [{ node, prefix, codes }] : [];
    });
    if (!dirs.length) continue;
    const run = (source) =>
      compiler.compile(source, { generate: false, filename: component.file }).warnings;
    try {
      const before = run(component.source);
      const existing = new Set(before.map((w) => w.code + ":" + w.start?.character));
      for (const dir of dirs) {
        for (const code of dir.codes) {
          const modified =
            dir.codes.length === 1
              ? replaceRange(component.source, dir.prefix, code.end)
              : replaceRange(component.source, code.start, code.end);
          const used = run(modified).some(
            (w) => w.code === code.code && !existing.has(w.code + ":" + w.start?.character),
          );
          if (!used)
            result.push(
              diagnostic(
                component.file,
                component.source,
                code.start,
                code.end,
                rule,
                "Unused svelte-ignore code '" + code.code + "'.",
                level,
              ),
            );
        }
      }
    } catch (error) {
      result.push(
        diagnostic(
          component.file,
          component.source,
          0,
          0,
          "svelte/system",
          "Could not verify svelte-ignore: " + error.message,
          "error",
        ),
      );
    }
  }
  return result;
}

function byteToOffset(text, offset) {
  return Buffer.from(text).subarray(0, offset).toString().length;
}
function oxlintRule(d) {
  const m = /^(.*?)\((.*?)\)$/.exec(d.code ?? "");
  return m ? (m[1] === "eslint" ? m[2] : m[1] + "/" + m[2]) : d.code;
}

// The transformed code introduces synthetic scopes, control-flow and calls.
// Only rules independent of those synthetic shapes are projected from it.
const shapeRules = new Set([
  "complexity",
  "max-depth",
  "prefer-const",
  "no-unused-expressions",
  "no-redeclare",
]);
const unsafeVirtualRules = new Set([
  ...shapeRules,
  "no-undef",
  "perfectionist/sort-imports",
  "local/sort-imports",
  "no-restricted-imports",
]);
function virtualRules(rules, shape) {
  return Object.fromEntries(
    Object.entries(rules ?? {}).filter(([name]) =>
      shape ? shapeRules.has(name) : !name.startsWith("svelte/") && !unsafeVirtualRules.has(name),
    ),
  );
}

// Keep synthetic rendering control flow out of structural checks. Each original
// template expression is wrapped in its own variable initializer, with a
// direct offset map. This retains exact nesting inside user-written callbacks.
function isolatedExpressions(component) {
  const candidates = [];
  const add = (node) => {
    if (node && Number.isInteger(node.start) && Number.isInteger(node.end) && node.end > node.start)
      candidates.push([node.start, node.end]);
  };
  walk(component.ast.fragment, (node) => {
    if (
      /^(?:ExpressionTag|RenderTag|HtmlTag|SpreadAttribute|.*Directive|.*Block)$/.test(node.type)
    ) {
      add(node.expression);
      if (node.type === "IfBlock") add(node.test);
      if (node.type === "EachBlock") add(node.key);
    }
  });
  candidates.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const spans = [];
  for (const candidate of candidates) {
    if (!spans.some((s) => candidate[0] >= s[0] && candidate[1] <= s[1])) spans.push(candidate);
  }
  let generated = "";
  const ranges = [];
  for (const [start, end] of spans) {
    generated += "const __oxvelte_expr_" + ranges.length + " = (";
    const offset = generated.length;
    generated += component.source.slice(start, end);
    ranges.push({ start, end, offset });
    generated += ");\n";
  }
  return {
    generated,
    mapper: {
      span(start, end) {
        const range = ranges.find((r) => start >= r.offset && start < r.offset + (r.end - r.start));
        if (!range) return null;
        const original = range.start + start - range.offset;
        return [original, Math.min(range.end, range.start + end - range.offset)];
      },
    },
  };
}

export function templateDiagnostics(cwd, components, configFile) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oxvelte-template-")));
  try {
    const original = JSON.parse(fs.readFileSync(path.resolve(cwd, configFile), "utf8"));
    const binary =
      process.env.OXVELTE_OXLINT ??
      path.join(
        cwd,
        "node_modules",
        ".bin",
        process.platform === "win32" ? "oxlint.exe" : "oxlint",
      );
    fs.symlinkSync(
      path.join(cwd, "node_modules"),
      path.join(root, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const results = [];
    for (const shape of [false, true]) {
      // Skip the second run when the project hasn't enabled shape-sensitive rules.
      if (
        shape &&
        ![original.rules, ...(original.overrides ?? []).map((o) => o.rules)].some((r) =>
          Object.keys(r ?? {}).some((k) => shapeRules.has(k)),
        )
      )
        continue;
      const mode = shape ? "shape" : "semantic";
      const work = path.join(root, mode);
      fs.mkdirSync(work);
      fs.symlinkSync(
        path.join(cwd, "node_modules"),
        path.join(work, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const config = {
        ...original,
        jsPlugins: shape
          ? []
          : (original.jsPlugins ?? [])
              .filter((p) => p !== "eslint-plugin-svelte")
              .map((p) => (typeof p === "string" && p.startsWith(".") ? path.resolve(cwd, p) : p)),
        ignorePatterns: [],
        // In shape mode only the explicit structural rules should run.
        ...(shape ? { categories: { correctness: "off" } } : {}),
        rules: virtualRules(original.rules, shape),
        overrides: (original.overrides ?? []).map((o) => ({
          ...o,
          files: o.files?.map((pattern) =>
            pattern.endsWith(".svelte") ? pattern + ".__oxvelte.ts" : pattern,
          ),
          rules: virtualRules(o.rules, shape),
        })),
        options: {
          ...original.options,
          respectEslintDisableDirectives: true,
          reportUnusedDisableDirectives: "off",
        },
      };
      delete config.$schema;
      const virtual = new Map();
      for (const component of components) {
        const relative = path.relative(cwd, component.file);
        if (relative.startsWith("..") || path.isAbsolute(relative))
          throw new Error("Template lint input is outside the project: " + component.file);
        const view = shape ? isolatedExpressions(component) : component;
        if (!view.generated) continue;
        const dest = path.join(work, relative + ".__oxvelte.ts");
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, view.generated);
        virtual.set(dest, { component, view });
      }
      if (!virtual.size) continue;
      const cfg = path.join(work, "oxlint.json");
      fs.writeFileSync(cfg, JSON.stringify(config));
      // oxlint writes its report to a file: under Bun it drops whatever does not fit a
      // pipe's buffer when the reader is slow, which truncated large reports on busy machines.
      const report = path.join(root, mode + "-oxlint-output.json");
      const reportFile = fs.openSync(report, "w");
      let run;
      try {
        run = spawnSync(binary, ["-c", cfg, "--format", "json", ...virtual.keys()], {
          cwd: work,
          encoding: "utf8",
          stdio: ["ignore", reportFile, "pipe"],
          maxBuffer: 64 * 1024 * 1024,
        });
      } finally {
        fs.closeSync(reportFile);
      }
      const stdout = fs.readFileSync(report, "utf8");
      const ended = run.signal ? "stopped by " + run.signal : "exit code " + run.status;
      if (run.error || !stdout)
        throw new Error("oxlint failed (" + ended + "): " + (run.error?.message ?? run.stderr));
      let output;
      try {
        output = JSON.parse(stdout);
      } catch {
        throw new Error(
          "Invalid oxlint output (" + ended + "): " + stdout.slice(0, 1000) + " " + run.stderr,
        );
      }
      for (const d of output.diagnostics ?? []) {
        if (!d.filename) continue;
        const entry = virtual.get(path.resolve(work, d.filename));
        const span = d.labels?.[0]?.span;
        if (!entry || !span) continue;
        const { component, view } = entry;
        const rule = oxlintRule(d);
        if (!rule || (shape && !shapeRules.has(rule))) continue;
        const start = byteToOffset(view.generated, span.offset);
        const end = byteToOffset(view.generated, span.offset + span.length);
        const mapped = view.mapper.span(start, end);
        if (!mapped) continue;
        const inScript = [component.ast.instance, component.ast.module].some(
          (s) => s && mapped[0] >= s.start && mapped[0] < s.end,
        );
        // Scripts are linted by normal oxlint already; no-unused-vars needs the
        // joined script+template scopes and is the exception.
        if (inScript && !rule.endsWith("no-unused-vars")) continue;
        const report = diagnostic(
          component.file,
          component.source,
          ...mapped,
          rule,
          d.message,
          d.severity,
        );
        if (!suppressed(component, rule, report.line)) results.push(report);
      }
    }
    return results;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
