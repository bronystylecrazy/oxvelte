import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { TraceMap, decodedMappings } from "@jridgewell/trace-mapping";

export function projectDependencies(cwd) {
  const require = createRequire(path.join(cwd, "package.json"));
  return {
    ts: require("typescript"),
    compiler: require("svelte/compiler"),
    ...require("svelte2tsx"),
    svelte2tsxDir: path.dirname(require.resolve("svelte2tsx/package.json")),
  };
}

export function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function position(starts, offset) {
  let lo = 0,
    hi = starts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid;
  }
  return { line: lo + 1, column: offset - starts[lo] + 1 };
}

// svelte2tsx emits a high-resolution map of original identifiers and expressions.
// Only project positions that really correspond to the original token are accepted;
// this excludes generated helpers, inserted returns, and synthetic component nodes.
export function sourceMapper(source, generated, map) {
  const originalStarts = lineStarts(source),
    generatedStarts = lineStarts(generated);
  const offsets = new Map();
  for (const [line, segments] of decodedMappings(new TraceMap(map)).entries()) {
    for (const segment of segments) {
      if (segment.length < 4) continue;
      const g = generatedStarts[line] + segment[0];
      const o = originalStarts[segment[2]] + segment[3];
      if (source[o] === generated[g]) offsets.set(g, o);
    }
  }
  return {
    originalStarts,
    offset(g) {
      return offsets.get(g);
    },
    span(start, end) {
      const first = offsets.get(start);
      if (first === undefined) return null;
      const last = offsets.get(end - 1);
      if (
        last !== undefined &&
        last >= first &&
        generated.slice(start, end) === source.slice(first, last + 1)
      ) {
        return [first, last + 1];
      }
      // Give a token-sized source span instead of crossing generated regions.
      return [first, first + 1];
    },
  };
}

export function createComponent(file, source, deps) {
  const ast = deps.compiler.parse(source, { filename: file, modern: true });
  const isTs =
    ast.instance?.attributes?.some((a) => a.name === "lang" && a.value?.[0]?.data === "ts") ||
    ast.module?.attributes?.some((a) => a.name === "lang" && a.value?.[0]?.data === "ts") ||
    /<script\b[^>]*\blang\s*=\s*['"]ts['"]/u.test(source);
  const result = deps.svelte2tsx(source, { filename: file, isTsFile: Boolean(isTs) });
  return {
    file,
    source,
    ast,
    generated: result.code,
    virtual: file + ".__oxvelte.ts",
    mapper: sourceMapper(source, result.code, result.map.toString()),
  };
}

export function createProject(cwd, files, deps, tsconfig) {
  const { ts } = deps;
  const configFile = path.resolve(cwd, tsconfig ?? "tsconfig.json");
  const read = ts.readConfigFile(configFile, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    path.dirname(configFile),
    undefined,
    configFile,
    undefined,
    [{ extension: ".svelte", isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }],
  );
  if (parsed.errors.length)
    throw new Error(
      parsed.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")).join("\n"),
    );
  const components = new Map(),
    failures = [];
  const selected = new Set(files);
  const projectFiles = [...new Set([...files, ...parsed.fileNames])];
  for (const file of projectFiles.filter((f) => f.endsWith(".svelte"))) {
    try {
      const component = createComponent(file, fs.readFileSync(file, "utf8"), deps);
      components.set(component.virtual, component);
    } catch (error) {
      if (selected.has(file)) failures.push({ file, error });
    }
  }
  const opts = { ...parsed.options, noEmit: true, noUnusedLocals: true, noUnusedParameters: true };
  const host = ts.createCompilerHost(opts, true);
  const exists = host.fileExists.bind(host),
    readFile = host.readFile.bind(host),
    getSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (file) => components.has(file) || exists(file);
  host.readFile = (file) => components.get(file)?.generated ?? readFile(file);
  host.getSourceFile = (file, language, ...rest) => {
    const component = components.get(file);
    return component
      ? ts.createSourceFile(file, component.generated, language, true, ts.ScriptKind.TS)
      : getSourceFile(file, language, ...rest);
  };
  // Resolve .svelte imports to our virtual files, not to a same-named .svelte.ts
  // controller (which is a different module in many SvelteKit projects).
  host.resolveModuleNameLiterals = (
    literals,
    containingFile,
    redirectedReference,
    options,
    containingSourceFile,
  ) =>
    literals.map((literal) => {
      if (literal.text.endsWith(".svelte")) {
        const resolution = ts.resolveModuleName(
          literal.text + ".__oxvelte.ts",
          containingFile,
          options,
          host,
          undefined,
          redirectedReference,
        );
        if (resolution.resolvedModule) return resolution;
        if (literal.text.startsWith(".")) {
          const file = path.resolve(path.dirname(containingFile), literal.text) + ".__oxvelte.ts";
          if (components.has(file))
            return { resolvedModule: { resolvedFileName: file, extension: ts.Extension.Ts } };
        }
      }
      return ts.resolveModuleName(
        literal.text,
        containingFile,
        options,
        host,
        undefined,
        redirectedReference,
      );
    });
  const shims = ["svelte-shims-v4.d.ts", "svelte-jsx-v4.d.ts"]
    .map((name) => path.join(deps.svelte2tsxDir, name))
    .filter(fs.existsSync);
  const roots = [
    ...new Set([
      ...projectFiles.filter((f) => !f.endsWith(".svelte")),
      ...components.keys(),
      ...shims,
    ]),
  ];
  const program = ts.createProgram(roots, opts, host);
  const checker = program.getTypeChecker();
  return { ts, program, checker, components, failures, deps };
}

export function diagnostic(file, source, start, end, rule, message, severity) {
  const starts = lineStarts(source);
  const a = position(starts, Math.max(0, start)),
    b = position(starts, Math.max(start, end));
  return { file, rule, severity, message, ...a, endLine: b.line, endColumn: b.column };
}
