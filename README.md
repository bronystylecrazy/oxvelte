<p align="center">
  <img src="assets/oxvelte.svg" alt="oxvelte logo" width="200">
</p>

# oxvelte

A Svelte linter written in Rust. Drop-in replacement for [eslint-plugin-svelte](https://github.com/sveltejs/eslint-plugin-svelte) — same rules, same diagnostics, **50-1000x faster**.

<p align="center">
  <img src="assets/compare.gif" alt="Side-by-side benchmark linting shadcn-svelte (1,603 files): eslint-plugin-svelte takes ~15s while oxvelte completes the same lint hundreds of times in the same window" width="900">
</p>

> **This codebase was written mainly with LLM assistance.**

## Personal fork: project-aware linting

This branch extends the Rust CLI with optional Bun-based project analysis. The
native Rust binary still works independently; the package launcher provides
TypeScript, compiler and Oxc integration. No ESLint runtime is required by
these new passes.

### Build and use locally

Prerequisites: Rust, Bun, and your Svelte project's existing `svelte`,
`typescript`, `svelte2tsx`, and (for the Oxc pass) `oxlint` development tools.

```sh
bun install --frozen-lockfile
bun run build:native
bun test
bun run pack:local
```

The final command creates a local tarball containing the Rust binary for the
current OS/architecture. Install that tarball into a project with
`bun add -D /absolute/path/to/bronystylecrazy-oxvelte-0.2.0-fork.4.tgz`.
No registry publication is needed. Build a separate tarball on Linux for
Linux CI. CI artifacts for supported platforms are built by the GitHub workflow.

From the Svelte project root:

```sh
bunx oxvelte lint src --components-only --compiler --oxlint-config .oxlintrc.json
bunx oxvelte lint src --typed-only
bunx oxvelte lint src --components-only --fix
```

Keep ordinary `oxlint` on the project's JS/TS source and Svelte scripts. The
new template pass transforms components with `svelte2tsx`; Oxc diagnostics
are mapped back to their original spans. Unused variable checking uses the
joint script/template scope. Structural rules (nesting, complexity, unused
expressions, etc.) have a separate isolated-expression pass to avoid counting
synthetic render wrappers. Script diagnostics other than unused variables
should still come from ordinary oxlint.

### Fast repeated linting

Add `--cache` to either lint command for development:

```sh
bunx oxvelte lint src --components-only --compiler --oxlint-config .oxlintrc.json --cache
bunx oxvelte lint src --typed-only --cache
```

The diagnostics cache uses content hashes rather than timestamps. The typed
pass records TypeScript's resolved source files, extended tsconfigs and
failed resolution paths, so changing an imported type or adding a previously
missing module invalidates the cached result. Type-dependent diagnostics are
never reused per file after a project change. Instead, unchanged Svelte-to-TS
transforms are reused individually and a fresh shared TypeScript program is
created. Automatic fixes bypass the diagnostics cache.

The default cache directory is `node_modules/.cache/oxvelte` (or
`.oxvelte-cache` without node_modules). It can be changed with
`--cache-location <dir>`; `--cache-debug` prints hit/miss and transform counts.
For custom rules that read non-source files outside the project, add repeated
`--cache-dependency <path>` arguments or run uncached. CI may always omit
`--cache` for a complete independent scan.

### Configuration

The package launcher supports ordered per-file overrides and ignore patterns.
For example:

```json
{
  "rules": {
    "svelte/no-at-html-tags": "error",
    "svelte/no-unused-props": "error",
    "svelte/no-navigation-without-resolve": "error",
    "svelte/no-unused-svelte-ignore": "error"
  },
  "overrides": [
    {
      "files": ["src/lib/components/ui/**/*.svelte"],
      "rules": { "svelte/no-navigation-without-resolve": "off" }
    }
  ],
  "ignorePatterns": ["**/generated/**"]
}
```

Use a dedicated config with the two typed rules disabled for the fast native
lint pass, and enable them in the typed configuration. `--typed-only` reads a
single TypeScript program for the selected project, including virtual Svelte
components and Svelte modules, and checks the two type-sensitive rules. It
can resolve imported route helpers through the actual `ResolvedPathname`
type, rather than assuming particular function names.

`--compiler` checks whether each Svelte warning ignore suppresses a real
compiler diagnostic. `--deny-warnings` makes warnings fail CI.
`--fix` applies an audited subset of native fixes, rejects invalid UTF-8 or
overlapping spans, reparses each pass, and atomically replaces the file.
Unverified fixes remain diagnostics rather than silently changing behavior.

### Internal Depot releases

The fork stays public, while the npm package is published only to the
authenticated Depot registry. Tag pushes build and test the Linux x64,
Linux ARM64, macOS ARM64 and Windows x64 binaries, then publish the tag
version as five packages: a lightweight JS launcher and four native optional
dependencies.

| Package | Platform |
|---|---|
| `@connected/oxvelte` | JS launcher (install this only) |
| `@connected/oxvelte-darwin-arm64` | macOS Apple Silicon |
| `@connected/oxvelte-linux-arm64` | Linux ARM64 |
| `@connected/oxvelte-linux-x64` | Linux x64 |
| `@connected/oxvelte-win32-x64` | Windows x64 |

Each native dependency declares its OS and CPU; Bun installs only the matching
package. Unsupported platforms can build locally or use `OXVELTE_NATIVE`.
The launcher references the exact same version of all four native packages.

The release job uses the repository secret `DEPOT_NPM_TOKEN`; use a dedicated
Depot service key restricted to these five npm repositories, not a
personal or namespace-wide token. The workflow never runs on pull requests,
and only the publish step gets the secret. The packaging script itself does
not read credentials or send network requests.

To release a new version, tag a tested commit in **this fork**, for example:

```sh
git tag v0.2.0-fork.6
git push origin v0.2.0-fork.6
```

The version comes from the tag; binaries publish before the launcher, and an
existing version is never overwritten. Retries verify the same artifact bytes.
For consumers with access to Depot, configure the `@connected` npm scope and
install the package with Bun:

```ini
@connected:registry=https://depot.cntt.app/npm/
```

```sh
depot login
bun add -D @connected/oxvelte
```

### Compatibility status

This is a practical first implementation, not a claim of complete ESLint
parity. The native engine still has upstream rule limitations. The project
passes rely on Svelte 5 and the project's TypeScript configuration, and
project-specific preprocessing and unusual source transformations may need
additional adapters. Generated helper diagnostics are intentionally excluded;
some lints whose meaning depends on the original Svelte AST or on an ESLint
plugin's parser services cannot be mapped with Oxc. Type-aware props and
navigation cover the common forms and still need wider fixture coverage.
Keep the existing lint gate until its own valid/invalid regression corpus
passes on both systems.

## Using with oxlint (recommended setup)

The fastest way to lint a SvelteKit project is **oxlint + oxvelte** together. They handle different concerns with zero overlap:

| Tool | What it lints | File types |
|------|--------------|------------|
| [oxlint](https://oxc.rs/docs/guide/usage/linter) | General JS/TS rules (`no-unused-vars`, `no-console`, type checks, imports, etc.) | `.js`, `.ts`, `.svelte` (`<script>` blocks only) |
| **oxvelte** | Svelte-specific rules (`infinite-reactive-loop`, `no-at-html-tags`, template issues, etc.) | `.svelte` |

oxlint can lint the JavaScript/TypeScript inside `.svelte` `<script>` blocks, but it does not lint Svelte templates, styles, or Svelte-specific component semantics. oxvelte covers that Svelte-specific layer: reactive patterns, template structure, style-related checks, and component conventions.

### Quick setup

```bash
# Install both
npm install -D oxlint
cargo install --git https://github.com/tolgaouz/oxvelte.git

# Add to package.json
```

```json
{
  "scripts": {
    "lint": "oxlint && oxvelte lint src/"
  }
}
```

That's it. Both tools work out of the box with zero config and sensible defaults.

### Agent-assisted migration

This repo also includes a `migrate-to-oxvelte` skill for the [skills](https://github.com/vercel-labs/skills) CLI. It guides agents through migrating from ESLint to the default `oxlint + oxvelte` stack, including custom-rule migration where possible.

Install the skill from this repository:

```bash
npx skills add tolgaouz/oxvelte --skill migrate-to-oxvelte
```

For Codex:

```bash
npx skills add tolgaouz/oxvelte --skill migrate-to-oxvelte -a codex -g
```

To inspect available skills before installing:

```bash
npx skills add tolgaouz/oxvelte --list
```

Once the public skills registry indexes it, it can also be discovered with:

```bash
npx skills find oxvelte
```

### Replacing eslint-plugin-svelte + ESLint

If you're migrating from the ESLint setup (`eslint-plugin-svelte` + `@eslint/js` + `typescript-eslint`), here's how the tools map:

| ESLint stack | Replacement |
|-------------|-------------|
| `@eslint/js` (core JS rules) | `oxlint` |
| `typescript-eslint` | `oxlint --tsconfig` |
| `eslint-plugin-svelte` | **`oxvelte`** |
| `eslint-plugin-import` | `oxlint` (built-in `--import-plugin`) |

```bash
# Before (ESLint, ~3-10 seconds)
eslint src/

# After (oxlint + oxvelte, ~200-400ms)
oxlint && oxvelte lint src/
```

If you have an existing eslint-plugin-svelte config, oxvelte can convert it:

```bash
oxvelte migrate eslint.config.js --write
```

### Full SvelteKit example

For a typical SvelteKit project with TypeScript:

```json
{
  "scripts": {
    "lint": "oxlint --tsconfig tsconfig.json && oxvelte lint src/",
    "lint:fix": "oxlint --fix --tsconfig tsconfig.json && oxvelte lint --fix src/"
  },
  "devDependencies": {
    "oxlint": "^1.58.0"
  }
}
```

```bash
# optional: configure oxlint
# .oxlintrc.json
{
  "plugins": ["typescript", "import", "unicorn"],
  "rules": {
    "no-console": "warn"
  }
}

# optional: configure oxvelte
# oxvelte.config.json
{
  "rules": {
    "svelte/no-at-html-tags": "error"
  },
  "settings": {
    "svelte": {
      "kit": {
        "files": { "routes": "src/routes" }
      }
    }
  }
}
```

### CI integration

Both tools return non-zero exit codes on errors, so they work naturally in CI:

```yaml
# GitHub Actions
- run: npx oxlint --tsconfig tsconfig.json
- run: oxvelte lint src/
```

For JSON output (useful for custom reporters or IDE integration):

```bash
oxlint --format json
oxvelte lint --json src/
```

## Install

### From GitHub

```bash
cargo install --git https://github.com/tolgaouz/oxvelte.git
```

### From source

```bash
git clone https://github.com/tolgaouz/oxvelte.git
cd oxvelte
cargo build --release
```

The binary will be at `./target/release/oxvelte`.

## Usage

```bash
oxvelte lint src/              # lint with recommended rules
oxvelte lint --json src/       # JSON output
oxvelte lint --fix src/        # auto-fix where supported
oxvelte lint --all-rules src/  # run all 78 rules
oxvelte rules                  # list available rules
```

## Configuration

Create `oxvelte.config.json` in your project root:

```json
{
  "rules": {
    "svelte/no-at-html-tags": "error",
    "svelte/button-has-type": ["warn", { "button": false }],
    "svelte/no-inline-styles": "off"
  },
  "settings": {
    "svelte": {
      "kit": {
        "files": { "routes": "src/routes" }
      }
    }
  }
}
```

**Rules** use the same names and options as eslint-plugin-svelte. Severity can be `"off"`, `"warn"`, or `"error"` (or `0`, `1`, `2`). Options are passed as the second element of a tuple: `["error", { ...options }]`.

**Settings** configure framework-specific behavior. The `svelte.kit.files.routes` setting tells SvelteKit-aware rules where your route files live.

Without a config file, oxvelte runs the **recommended** ruleset (same as eslint-plugin-svelte's `flat/recommended`).

## Custom rules

Project-specific conventions that don't belong in the shared ruleset — forbidden imports, naming schemes, required attributes — can be written in JavaScript and loaded via `customRules`:

```json
{
  "rules": { "custom/no-div-without-class": "error" },
  "customRules": ["./rules/*.js"]
}
```

```javascript
// ./rules/no-div-without-class.js
export default {
  name: "custom/no-div-without-class",
  run(ctx) {
    ctx.walk((node) => {
      if (node.type === "Element" && node.name === "div") {
        const hasClass = node.attributes.some(
          (a) => a.type === "NormalAttribute" && a.name === "class",
        );
        if (!hasClass) ctx.diagnostic("div must have a class attribute", node.span);
      }
    });
  },
};
```

Rules run in an embedded [Boa](https://boajs.dev/) engine — no Node.js dependency, no IPC. Requires the `custom-rules` feature at build time (`cargo install … --features custom-rules`).

Full reference — AST shape, `ctx` API, auto-fix, limitations — in [`docs/custom-rules.md`](docs/custom-rules.md).

## What's implemented

- **78 lint rules** from eslint-plugin-svelte, all ported to Rust
- **Full Svelte 4 + Svelte 5** template parser (106/106 parser fixture tests)
- **281 tests passing** (lint rules + parser fixtures)
- **Parallel file processing** via rayon
- **eslint-disable** / **svelte-ignore** comment directives
- **Auto-fix** support for fixable rules (`--fix`)

### Intentionally excluded rules

A few eslint-plugin-svelte rules are **not** implemented by design:

- **`valid-compile`** — this rule *is* the Svelte compiler. Running it in a linter means invoking the full compiler on every file, which defeats the purpose of a fast native tool. Svelte already reports these errors at build time.
- **`no-unused-svelte-ignore`** — requires the Svelte compiler to know which diagnostics were actually suppressed. Again, Svelte itself warns about this at build time.
- **`indent`** — a formatting rule, not a lint rule. eslint-plugin-svelte itself marks it `recommended: false` with `conflictWithPrettier: true`. oxc tracks ESLint's `indent` as [🚫 *Not intending to implement*](https://github.com/oxc-project/oxc/issues/479) (*"Deprecated stylistic rule, can be used via the stylistic eslint plugin as a JS Plugin if necessary"*), and `@typescript-eslint/indent` is [likewise deprecated upstream](https://github.com/oxc-project/oxc/issues/503). Layout belongs in a formatter — use Prettier or `oxfmt`; don't re-encode it as lint diagnostics.

These rules add latency with zero incremental value — your build step (or formatter) already catches them.

## Project structure

```
src/                    all Rust code
  main.rs               CLI entry point
  parser/               Svelte template parser
  linter/rules/         lint rules (one file per rule)
  ast.rs                Svelte AST types
Cargo.toml              dependencies
README.md               you are here
```

## License

MIT
