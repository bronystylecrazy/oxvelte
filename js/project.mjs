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
  let offsets;
  function mappedOffset(g) {
    if (!offsets) {
      offsets = new Int32Array(generated.length + 1).fill(-1);
      for (const [line, segments] of decodedMappings(new TraceMap(map)).entries()) {
        for (const segment of segments) {
          if (segment.length < 4) continue;
          const generatedOffset = generatedStarts[line] + segment[0];
          const originalOffset = originalStarts[segment[2]] + segment[3];
          if (source[originalOffset] === generated[generatedOffset])
            offsets[generatedOffset] = originalOffset;
        }
      }
    }
    const value = offsets[g];
    return value >= 0 ? value : undefined;
  }
  return {
    originalStarts,
    offset(g) {
      return mappedOffset(g);
    },
    span(start, end) {
      const first = mappedOffset(start);
      if (first === undefined) return null;
      const last = mappedOffset(end - 1);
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

export function createComponent(file, source, deps, transforms) {
  let result = transforms?.get(file, source);
  if (!result) {
    // Svelte2tsx already parses/validates the component. The compiler AST is
    // only needed by the template/ignore passes, not by typed-only analysis.
    const isTs = /<script\b[^>]*\blang\s*=\s*(?:"ts"|'ts'|ts(?=[\s>]))/iu.test(source);
    const transformed = deps.svelte2tsx(source, { filename: file, isTsFile: isTs });
    result = { code: transformed.code, map: transformed.map.toString() };
    transforms?.put(file, source, result);
  }
  let ast;
  return {
    file,
    source,
    get ast() {
      return (ast ??= deps.compiler.parse(source, { filename: file, modern: true }));
    },
    generated: result.code,
    virtual: file + ".__oxvelte.ts",
    mapper: sourceMapper(source, result.code, result.map),
  };
}

export function createProject(cwd, files, deps, tsconfig, transforms) {
  const { ts } = deps;
  const configFile = path.resolve(cwd, tsconfig ?? "tsconfig.json");
  const dependencyFiles = new Set([configFile]),
    missingFiles = new Set();
  const configHost = {
    ...ts.sys,
    readFile(file) {
      const value = ts.sys.readFile(file);
      if (value !== undefined) dependencyFiles.add(path.resolve(file));
      else missingFiles.add(path.resolve(file));
      return value;
    },
  };
  const read = ts.readConfigFile(configFile, configHost.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    configHost,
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
      const component = createComponent(file, fs.readFileSync(file, "utf8"), deps, transforms);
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
  host.readFile = (file) => {
    const component = components.get(file);
    if (component) return component.generated;
    const value = readFile(file);
    if (value !== undefined) dependencyFiles.add(path.resolve(file));
    else missingFiles.add(path.resolve(file));
    return value;
  };
  host.getSourceFile = (file, language, ...rest) => {
    const component = components.get(file);
    return component
      ? ts.createSourceFile(file, component.generated, language, true, ts.ScriptKind.TS)
      : getSourceFile(file, language, ...rest);
  };
  // The custom resolver must supply TypeScript's module-resolution cache.
  // Otherwise hundreds of imports of the same packages are resolved from scratch.
  const resolutionCache = ts.createModuleResolutionCache(
    cwd,
    host.getCanonicalFileName.bind(host),
    opts,
  );
  function memoizeHost(name) {
    if (!host[name]) return;
    const original = host[name].bind(host);
    const cache = new Map();
    host[name] = (file) => {
      if (cache.has(file)) return cache.get(file);
      const value = original(file);
      if (!value && (name === "fileExists" || name === "directoryExists"))
        missingFiles.add(path.resolve(file));
      cache.set(file, value);
      return value;
    };
  }
  for (const method of ["fileExists", "directoryExists", "getDirectories", "realpath"])
    memoizeHost(method);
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
      const mode = ts.getModeForUsageLocation?.(containingSourceFile, literal, options);
      if (literal.text.endsWith(".svelte")) {
        const resolution = ts.resolveModuleName(
          literal.text + ".__oxvelte.ts",
          containingFile,
          options,
          host,
          resolutionCache,
          redirectedReference,
          mode,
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
        resolutionCache,
        redirectedReference,
        mode,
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
  for (const file of program.getSourceFiles())
    dependencyFiles.add(components.get(file.fileName)?.file ?? file.fileName);
  return { ts, program, checker, components, failures, deps, dependencyFiles, missingFiles };
}

export function diagnostic(file, source, start, end, rule, message, severity) {
  const starts = lineStarts(source);
  const a = position(starts, Math.max(0, start)),
    b = position(starts, Math.max(start, end));
  return { file, rule, severity, message, ...a, endLine: b.line, endColumn: b.column };
}
