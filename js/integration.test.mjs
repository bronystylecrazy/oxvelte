import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runLint } from "./cli.mjs";
import { createComponent, projectDependencies } from "./project.mjs";
import { collectFiles, effectiveConfig } from "./config.mjs";
import { groupMissing, missingChanged } from "./cache.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
let cwd;
const native = path.join(
  repo,
  "bin",
  process.platform + "-" + process.arch,
  process.platform === "win32" ? "oxvelte.exe" : "oxvelte",
);
const write = (name, text) => {
  const p = path.join(cwd, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};

beforeAll(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oxvelte-test-")));
  fs.symlinkSync(
    path.join(repo, "node_modules"),
    path.join(cwd, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  write("package.json", JSON.stringify({ type: "module", devDependencies: { svelte: "^5.0.0" } }));
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        strict: true,
        module: "ESNext",
        moduleResolution: "Bundler",
        target: "ESNext",
        skipLibCheck: true,
        types: ["svelte"],
      },
      include: ["src/**/*"],
    }),
  );
  write(
    "src/ambient.d.ts",
    `
declare module '$app/types' { export type ResolvedPathname = string & { readonly __resolved: unique symbol }; }
declare module '$app/paths' { import type { ResolvedPathname } from '$app/types'; export function resolve(path:string):ResolvedPathname; }
declare module '$app/navigation' { export function goto(path:string):Promise<void>; }
`,
  );
  write(
    "oxvelte.config.json",
    JSON.stringify({
      rules: {
        "svelte/no-navigation-without-resolve": "error",
        "svelte/no-unused-props": "error",
        "svelte/no-unused-svelte-ignore": "error",
        "svelte/no-useless-mustaches": "error",
        "svelte/require-each-key": "error",
      },
    }),
  );
  write(
    "oxlint.json",
    JSON.stringify({
      categories: { correctness: "off" },
      rules: {
        "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
        "no-nested-ternary": "error",
      },
    }),
  );
  write(
    "src/fixture.svelte",
    `<script lang="ts">
  import { goto as go } from '$app/navigation';
  import { resolve } from '$app/paths';
  interface Props { shown: string; missing: number; }
  let { shown }: Props = $props();
  const used = $state(true);
  const unused = $state(2);
  const other = $state(false);
  const helper = () => resolve('/record');
  function jump() { go(helper()); go('/record'); }
</script>
<!-- svelte-ignore a11y_missing_attribute -->
<p>Visible</p>
<a href={helper()}>Good</a>
<a href="/record">Bad</a>
<button onclick={jump}>{used ? (other ? shown : 'no') : 'maybe'}</button>
`,
  );
  write("src/used-ignore.svelte", "<!-- svelte-ignore a11y_missing_attribute -->\n<a>link</a>\n");
  write(
    "src/ok.svelte",
    `<script lang="ts">
  import { resolve } from '$app/paths';
  import { goto } from '$app/navigation';
  const path = resolve('/record');
  let count=$state(1);
</script>
<a href={path} onclick={() => goto(path)}>{count}</a>\n`,
  );
});
afterAll(() => {
  if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
});

describe("project-aware lint", () => {
  test("typed props, unresolved links and goto are detected; resolved values pass", () => {
    const results = runLint(
      { "typed-only": true, typed: true, paths: ["src/fixture.svelte", "src/ok.svelte"] },
      cwd,
    );
    expect(
      results.filter((d) => d.rule === "svelte/no-unused-props").map((d) => d.message),
    ).toEqual(["'missing' is an unused Props property."]);
    const nav = results.filter((d) => d.rule === "svelte/no-navigation-without-resolve");
    expect(nav.some((d) => d.message.includes("goto"))).toBe(true);
    expect(nav.some((d) => d.message.includes("href"))).toBe(true);
    expect(nav).toHaveLength(2);
    expect(results.every((d) => d.file.endsWith("fixture.svelte"))).toBe(true);
  });

  test("virtual Oxc rules find unused script variable and nested ternary, not markup reads", () => {
    const results = runLint(
      { "oxlint-config": "oxlint.json", paths: ["src/fixture.svelte", "src/ok.svelte"] },
      cwd,
    );
    const unused = results.filter((d) => d.rule.endsWith("no-unused-vars"));
    expect(unused.some((d) => d.message.includes("unused"))).toBe(true);
    expect(unused.some((d) => d.message.includes("used") && !d.message.includes("unused"))).toBe(
      false,
    );
    expect(results.some((d) => d.rule === "no-nested-ternary" && d.line === 16)).toBe(true);
  });

  test("custom Oxc plugin sees JavaScript spread expressions in markup", () => {
    write(
      "local.mjs",
      `export default {meta:{name:'project'},rules:{'forbid-conditional-spread':{meta:{messages:{bad:'Conditional spread'}},create(context){return {SpreadElement(node){if(node.argument.type==='ConditionalExpression')context.report({node,messageId:'bad'});}}}}}};`,
    );
    write(
      "custom.json",
      JSON.stringify({
        categories: { correctness: "off" },
        jsPlugins: ["./local.mjs"],
        rules: { "project/forbid-conditional-spread": "error" },
      }),
    );
    write(
      "src/custom.svelte",
      `<script>let enabled=$state(true);</script><p>{[...(enabled ? ['yes'] : [])].join(',')}</p>`,
    );
    const results = runLint({ "oxlint-config": "custom.json", paths: ["src/custom.svelte"] }, cwd);
    expect(results.some((d) => d.rule === "project/forbid-conditional-spread")).toBe(true);
  });

  test("Svelte-only Oxc overrides also apply to virtual template expressions", () => {
    write(
      "component-override.json",
      JSON.stringify({
        categories: { correctness: "off" },
        overrides: [{ files: ["**/*.svelte"], rules: { "no-nested-ternary": "error" } }],
      }),
    );
    write("src/override.svelte", "<p>{true ? (false ? 'one' : 'two') : 'three'}</p>");
    const results = runLint(
      { "oxlint-config": "component-override.json", paths: ["src/override.svelte"] },
      cwd,
    );
    expect(results.some((d) => d.rule === "no-nested-ternary")).toBe(true);
  });

  test.skipIf(process.platform === "win32")(
    "reads the oxlint report from a file, so a report larger than a pipe buffer is not cut short",
    () => {
      const oxlint = write(
        "report-only-to-a-file.sh",
        `#!/bin/sh
if [ -f /dev/stdout ]; then
  printf '{ "diagnostics": [] }'
else
  printf '{ "diagnostics": [{"message": "cut sh'
fi
`,
      );
      fs.chmodSync(oxlint, 0o755);
      write("piped.json", JSON.stringify({ categories: { correctness: "off" } }));
      write("src/piped.svelte", "<p>{1 + 1}</p>");
      const previous = process.env.OXVELTE_OXLINT;
      process.env.OXVELTE_OXLINT = oxlint;
      try {
        expect(runLint({ "oxlint-config": "piped.json", paths: ["src/piped.svelte"] }, cwd)).toEqual(
          [],
        );
      } finally {
        if (previous === undefined) delete process.env.OXVELTE_OXLINT;
        else process.env.OXVELTE_OXLINT = previous;
      }
    },
  );

  test("structural template rules count original control flow, not render wrappers", () => {
    write(
      "shape.json",
      JSON.stringify({
        categories: { correctness: "off" },
        rules: { complexity: ["error", 2], "max-depth": ["error", 1] },
      }),
    );
    write(
      "src/shape.svelte",
      `<button onclick={() => { if (true) { if (true) { if (true) { console.log('x'); } } } }}>go</button>`,
    );
    const results = runLint({ "oxlint-config": "shape.json", paths: ["src/shape.svelte"] }, cwd);
    expect(results.some((d) => d.rule === "complexity")).toBe(true);
    expect(results.some((d) => d.rule === "max-depth")).toBe(true);
  });

  test("compiler-backed ignores distinguish actual warning suppression", () => {
    const results = runLint(
      { compiler: true, paths: ["src/fixture.svelte", "src/used-ignore.svelte"] },
      cwd,
    );
    const ignores = results.filter((d) => d.rule === "svelte/no-unused-svelte-ignore");
    expect(ignores).toHaveLength(1);
    expect(ignores[0].file.endsWith("fixture.svelte")).toBe(true);
    expect(ignores[0].message).toContain("a11y_missing_attribute");
  });

  test("multiple compiler ignore codes report only the unused code", () => {
    write(
      "src/multi-ignore.svelte",
      "<!-- svelte-ignore a11y_missing_attribute, a11y_click_events_have_key_events -->\n<a>link</a>\n",
    );
    const results = runLint({ compiler: true, paths: ["src/multi-ignore.svelte"] }, cwd).filter(
      (d) => d.rule === "svelte/no-unused-svelte-ignore",
    );
    expect(results).toHaveLength(1);
    expect(results[0].message).toContain("a11y_click_events_have_key_events");
  });

  test("rules support per-path overrides and ordered ignores", () => {
    const dir = path.join(cwd, "src");
    const cfg = {
      rules: { foo: "error" },
      overrides: [
        { files: ["src/**/*.svelte"], rules: { foo: "off" } },
        { files: ["src/ok.svelte"], rules: { foo: "warn" } },
      ],
      ignorePatterns: ["src/used-ignore.svelte"],
    };
    expect(effectiveConfig(cfg, path.join(dir, "ok.svelte"), cwd).rules.foo).toBe("warn");
    expect(effectiveConfig(cfg, path.join(dir, "fixture.svelte"), cwd).rules.foo).toBe("off");
    expect(collectFiles([dir], cwd, cfg).some((f) => f.endsWith("used-ignore.svelte"))).toBe(false);
  });

  test("source mapper preserves UTF-16 positions", () => {
    const component = createComponent(
      "unicode.svelte",
      '<p>ไทย {true ? "ก" : "ข"}</p>',
      projectDependencies(cwd),
    );
    const offset = component.generated.indexOf("true ?");
    expect(component.mapper.offset(offset)).toBe(component.source.indexOf("true ?"));
  });
});

describe("native CLI", () => {
  test("applies a safe text fix but never replaces the whole attribute", () => {
    const file = write("src/fix.svelte", "<p title={'Hello'}>{'World'}</p>");
    const run = spawnSync(
      native,
      ["lint", "--fix", "--config", path.join(cwd, "oxvelte.config.json"), file],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(1);
    expect(fs.readFileSync(file, "utf8")).toBe("<p title={'Hello'}>World</p>");
  });
  test("strict warnings fail CI", () => {
    const file = write("src/warn.svelte", "{#each [1] as n}<p>{n}</p>{/each}");
    const run = spawnSync(native, ["lint", "--deny-warnings", file], { encoding: "utf8" });
    expect(run.status).toBe(1);
  });
  test("missing file is not accepted as a clean run by launcher or native CLI", () => {
    expect(() => runLint({ paths: ["does-not-exist.svelte"] }, cwd)).toThrow();
    expect(
      spawnSync(native, ["lint", path.join(cwd, "does-not-exist.svelte")], { encoding: "utf8" })
        .status,
    ).not.toBe(0);
  });
  test("non-recommended rules can be explicitly enabled", () => {
    const file = write("src/optional.svelte", "<button>Click</button>");
    const config = write(
      "optional.json",
      JSON.stringify({ rules: { "svelte/button-has-type": "error" } }),
    );
    const run = spawnSync(native, ["lint", "--json", "--config", config, file], {
      encoding: "utf8",
    });
    expect(JSON.parse(run.stdout).some((d) => d.rule === "svelte/button-has-type")).toBe(true);
  });
});

describe("content-addressed diagnostics cache", () => {
  const cacheOptions = () => ({ cache: true, "cache-location": ".oxvelte-cache" });
  test("warm result is reused, and same-timestamp edits invalidate it", () => {
    const file = write("src/cache-native.svelte", "<p>Clean</p>");
    const options = { ...cacheOptions(), paths: ["src/cache-native.svelte"] };
    expect(runLint(options, cwd)).toHaveLength(0);
    const dir = path.join(cwd, ".oxvelte-cache");
    const record = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => path.join(dir, f))[0];
    const before = fs.statSync(record).ino;
    expect(runLint(options, cwd)).toHaveLength(0);
    expect(fs.statSync(record).ino).toBe(before); // no atomic rewrite on a hit
    const stamp = fs.statSync(file);
    fs.writeFileSync(file, "<p>{'Bad'}</p>");
    fs.utimesSync(file, stamp.atime, stamp.mtime);
    expect(runLint(options, cwd).some((d) => d.rule === "svelte/no-useless-mustaches")).toBe(true);
  });

  test("fix always bypasses cached diagnostics", () => {
    const file = write("src/cache-fix.svelte", "<p>{'Hello'}</p>");
    const options = { ...cacheOptions(), paths: ["src/cache-fix.svelte"] };
    expect(runLint(options, cwd).some((d) => d.rule === "svelte/no-useless-mustaches")).toBe(true);
    expect(runLint({ ...options, fix: true }, cwd)).toHaveLength(0);
    expect(fs.readFileSync(file, "utf8")).toBe("<p>Hello</p>");
    expect(runLint(options, cwd)).toHaveLength(0);
  });

  test("typed results invalidate on external dependency content and reuse unchanged transforms", () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "oxvelte-external-")));
    try {
      const helper = path.join(outside, "helper.ts");
      fs.writeFileSync(
        helper,
        `import type { ResolvedPathname } from '$app/types';
export function destination(): ResolvedPathname { return '' as ResolvedPathname; }`,
      );
      const relative = path
        .relative(path.join(cwd, "src"), helper)
        .split(path.sep)
        .join("/")
        .replace(/\.ts$/, ".js");
      write(
        "src/cache-typed.svelte",
        `<script lang="ts">import { destination } from '${relative}';</script><a href={destination()}>Go</a>`,
      );
      const options = {
        ...cacheOptions(),
        "typed-only": true,
        typed: true,
        paths: ["src/cache-typed.svelte"],
      };
      expect(runLint(options, cwd)).toHaveLength(0);
      expect(runLint(options, cwd)).toHaveLength(0);
      const transformDir = path.join(cwd, ".oxvelte-cache", "transforms");
      const artifacts = fs
        .readdirSync(transformDir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => path.join(transformDir, f));
      expect(artifacts.length).toBeGreaterThan(0);
      const inodes = new Map(artifacts.map((f) => [f, fs.statSync(f).ino]));
      fs.writeFileSync(helper, `export function destination(): string { return '/record'; }`);
      expect(
        runLint(options, cwd).some((d) => d.rule === "svelte/no-navigation-without-resolve"),
      ).toBe(true);
      expect(artifacts.every((f) => fs.statSync(f).ino === inodes.get(f))).toBe(true);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("changing a rule configuration invalidates a warm cache", () => {
    write("src/cache-config.svelte", "<p>{'Hello'}</p>");
    const config = write(
      "cache-rules.json",
      JSON.stringify({ rules: { "svelte/no-useless-mustaches": "off" } }),
    );
    const options = { ...cacheOptions(), config, paths: ["src/cache-config.svelte"] };
    expect(runLint(options, cwd)).toHaveLength(0);
    expect(runLint(options, cwd)).toHaveLength(0);
    fs.writeFileSync(config, JSON.stringify({ rules: { "svelte/no-useless-mustaches": "error" } }));
    expect(runLint(options, cwd).some((d) => d.rule === "svelte/no-useless-mustaches")).toBe(true);
  });

  test("a previously unresolved external import cannot remain cached", () => {
    const outside = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "oxvelte-external-new-")),
    );
    try {
      const helper = path.join(outside, "new-dir", "helper.ts");
      const relative = path
        .relative(path.join(cwd, "src"), helper)
        .split(path.sep)
        .join("/")
        .replace(/\.ts$/, ".js");
      write(
        "src/cache-missing.svelte",
        `<script lang="ts">import { destination } from '${relative}';</script><a href={destination()}>Go</a>`,
      );
      const options = {
        ...cacheOptions(),
        "typed-only": true,
        typed: true,
        paths: ["src/cache-missing.svelte"],
      };
      expect(
        runLint(options, cwd).some((d) => d.rule === "svelte/no-navigation-without-resolve"),
      ).toBe(true);
      expect(
        runLint(options, cwd).some((d) => d.rule === "svelte/no-navigation-without-resolve"),
      ).toBe(true);
      fs.mkdirSync(path.dirname(helper), { recursive: true });
      fs.writeFileSync(
        helper,
        `import type { ResolvedPathname } from '$app/types'; export function destination(): ResolvedPathname { return '' as ResolvedPathname; }`,
      );
      expect(runLint(options, cwd)).toHaveLength(0);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("missing resolution paths compress and invalidate when the missing ancestor appears", () => {
    const parent = path.join(cwd, "new-dependency-dir");
    const paths = [path.join(parent, "one.ts"), path.join(parent, "nested", "two.ts")];
    const groups = groupMissing(paths);
    expect(groups).toEqual([[cwd, ["new-dependency-dir"]]]);
    expect(missingChanged(groups)).toBe(false);
    fs.mkdirSync(parent);
    expect(missingChanged(groups)).toBe(true);
  });
});
