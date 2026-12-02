import fs from "node:fs";
import { diagnostic } from "./project.mjs";
import { severity } from "./config.mjs";

const NAV_RULE = "svelte/no-navigation-without-resolve";
const PROPS_RULE = "svelte/no-unused-props";

export function visitTs(ts, root, visit) {
  function walk(node) {
    visit(node);
    ts.forEachChild(node, walk);
  }
  walk(root);
}

function importReference(ts, checker, expression) {
  if (ts.isIdentifier(expression)) {
    const symbol = checker.getSymbolAtLocation(expression);
    for (const decl of symbol?.declarations ?? []) {
      if (ts.isImportSpecifier(decl)) {
        const module = decl.parent.parent.parent.moduleSpecifier;
        if (ts.isStringLiteral(module)) return [module.text, (decl.propertyName ?? decl.name).text];
      }
    }
  }
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    const symbol = checker.getSymbolAtLocation(expression.expression);
    for (const decl of symbol?.declarations ?? []) {
      if (ts.isNamespaceImport(decl)) {
        const module = decl.parent.parent.moduleSpecifier;
        if (ts.isStringLiteral(module)) return [module.text, expression.name.text];
      }
    }
  }
  return null;
}

function resolvedPathType(checker) {
  const module = checker.getAmbientModules().find((m) => m.name === '"$app/types"');
  const symbol =
    module && checker.getExportsOfModule(module).find((s) => s.name === "ResolvedPathname");
  return symbol && checker.getDeclaredTypeOfSymbol(symbol);
}

function staticPrefix(ts, expr) {
  if (ts.isStringLiteralLike(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) return expr.head.text;
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken)
    return staticPrefix(ts, expr.left);
  return null;
}

function permittedNavigation(ts, checker, resolved, node, kind, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const recur = (value) => permittedNavigation(ts, checker, resolved, value, kind, new Set(seen));
  if (ts.isParenthesizedExpression(node)) return recur(node.expression);
  if (ts.isConditionalExpression(node)) return recur(node.whenTrue) && recur(node.whenFalse);
  if (ts.isCallExpression(node)) {
    const ref = importReference(ts, checker, node.expression);
    if (ref && ref[0] === "$app/paths" && ["resolve", "asset"].includes(ref[1])) return true;
  }
  if (kind === "href") {
    const prefix = staticPrefix(ts, node);
    if (prefix !== null && (/^[a-z+][a-z0-9+.-]*:/i.test(prefix) || prefix.startsWith("#")))
      return true;
    if (
      node.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(node) && node.text === "undefined")
    )
      return true;
  } else if (kind !== "goto" && ts.isStringLiteralLike(node) && node.text === "") return true;

  let type = checker.getTypeAtLocation(node);
  if (kind === "href") type = checker.getNonNullableType(type);
  // Equivalence rather than a one-direction subtype check: a literal route is
  // not evidence that SvelteKit resolve() was used. Reject any/unknown/never.
  if (
    resolved &&
    !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) &&
    checker.isTypeAssignableTo(type, resolved) &&
    checker.isTypeAssignableTo(resolved, type)
  )
    return true;
  if (
    kind === "href" &&
    checker.getTypeAtLocation(node).flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)
  )
    return true;

  if (ts.isIdentifier(node)) {
    const symbol = checker.getSymbolAtLocation(node);
    for (const decl of symbol?.declarations ?? []) {
      if (ts.isVariableDeclaration(decl) && decl.initializer && recur(decl.initializer))
        return true;
    }
  }
  return false;
}

function propertyName(ts, name) {
  return name &&
    (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
    ? name.text
    : null;
}

function isExternalRel(ts, checker, node) {
  if (!node) return false;
  if (ts.isStringLiteralLike(node)) return node.text.split(/\s+/).includes("external");
  if (ts.isIdentifier(node)) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    return !!(
      declaration &&
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer &&
      ts.isStringLiteralLike(declaration.initializer) &&
      declaration.initializer.text.split(/\s+/).includes("external")
    );
  }
  return false;
}

// Build precise symbol-based usage paths, including transformed template reads.
function pathsForBindings(ts, checker, file, bindings) {
  const names = new Set(),
    targets = new Map(),
    results = new Map();
  for (const binding of bindings) {
    const token = checker.getSymbolAtLocation(binding);
    if (!token) continue;
    names.add(binding.text);
    targets.set(token, binding);
    results.set(binding, []);
  }
  if (!targets.size) return results;
  visitTs(ts, file, (node) => {
    if (!ts.isIdentifier(node) || !names.has(node.text)) return;
    const binding = targets.get(checker.getSymbolAtLocation(node));
    if (!binding || node === binding) return;
    let current = node,
      parts = [];
    while (current.parent) {
      const parent = current.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === current) {
        parts.push(parent.name.text);
      } else if (
        ts.isElementAccessExpression(parent) &&
        parent.expression === current &&
        ts.isStringLiteralLike(parent.argumentExpression)
      ) {
        parts.push(parent.argumentExpression.text);
      } else break;
      current = parent;
    }
    results.get(binding).push(parts);
  });
  return results;
}

function checkProps(project, file, node, component, report, options) {
  const { ts, checker } = project;
  if (
    !ts.isVariableDeclaration(node) ||
    !node.type ||
    !node.initializer ||
    !ts.isCallExpression(node.initializer) ||
    !ts.isIdentifier(node.initializer.expression) ||
    node.initializer.expression.text !== "$props"
  )
    return;
  if (component.mapper.offset(node.name.getStart(file)) === undefined) return;
  const propsType = checker.getTypeFromTypeNode(node.type);
  if (propsType.flags & ts.TypeFlags.Any) return;
  const ignoreProps = (options.ignorePropertyPatterns ?? []).map((p) => new RegExp(p));
  const ignoreTypes = (options.ignoreTypePatterns ?? []).map((p) => new RegExp(p));
  const paths = [];
  if (ts.isObjectBindingPattern(node.name)) {
    if (node.name.elements.length === 0 || node.name.elements.some((e) => e.dotDotDotToken)) return;
    const usedPaths = pathsForBindings(
      ts,
      checker,
      file,
      node.name.elements.map((e) => e.name).filter(ts.isIdentifier),
    );
    for (const element of node.name.elements) {
      const original = propertyName(ts, element.propertyName ?? element.name);
      if (!original) continue;
      // A destructured prop is declared-used even if its local binding is unused
      // (the separate no-unused-vars rule checks the binding).
      if (ts.isIdentifier(element.name)) {
        const used = usedPaths.get(element.name) ?? [];
        if (used.length === 0) paths.push([original]);
        for (const p of used) paths.push([original, ...p]);
      } else paths.push([original]);
    }
  } else if (ts.isIdentifier(node.name)) {
    paths.push(...(pathsForBindings(ts, checker, file, [node.name]).get(node.name) ?? []));
  } else return;

  function check(type, prefix, usages, ancestors) {
    type = checker.getNonNullableType(type);
    if (
      ancestors.has(type) ||
      type.isClass?.() ||
      type.getConstructSignatures().length ||
      ignoreTypes.some((p) => p.test(checker.typeToString(type)) || p.test(type.symbol?.name ?? ""))
    )
      return;
    const visited = new Set(ancestors).add(type);
    if (usages.some((p) => p.length === 0)) return; // whole object escaped or read
    for (const prop of checker.getPropertiesOfType(type)) {
      const declarations = prop.getDeclarations() ?? [];
      if (
        !declarations.length ||
        declarations.every((d) =>
          d.getSourceFile().fileName.includes("/node_modules/typescript/lib/"),
        )
      )
        continue;
      if (!options.checkImportedTypes && !declarations.every((d) => d.getSourceFile() === file))
        continue;
      if (ignoreProps.some((p) => p.test(prop.name))) continue;
      const uses = usages.filter((p) => p[0] === prop.name).map((p) => p.slice(1));
      if (!uses.length) {
        const name = [...prefix, prop.name].join(".");
        report(node.name, PROPS_RULE, "'" + name + "' is an unused Props property.");
      } else if (!options.allowUnusedNestedProperties && !uses.some((p) => p.length === 0)) {
        const child = checker.getTypeOfSymbolAtLocation(
          prop,
          prop.valueDeclaration ?? declarations[0],
        );
        check(child, [...prefix, prop.name], uses, visited);
      }
    }
    if (
      prefix.length === 0 &&
      (type.getStringIndexType() || type.getNumberIndexType()) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      report(
        node.name,
        PROPS_RULE,
        "Index signature is unused. Consider using rest operator (...) to capture remaining properties.",
      );
    }
  }
  check(propsType, [], paths, new Set());
}

const navigationNames = new Set(["goto", "pushState", "replaceState"]);
function navigationCandidates(ts, sourceFile) {
  const locals = new Set(),
    namespaces = new Set();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "$app/navigation"
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else
      for (const specifier of bindings.elements) {
        if (navigationNames.has((specifier.propertyName ?? specifier.name).text))
          locals.add(specifier.name.text);
      }
  }
  return (expression) =>
    (ts.isIdentifier(expression) && locals.has(expression.text)) ||
    (ts.isPropertyAccessExpression(expression) &&
      ts.isIdentifier(expression.expression) &&
      namespaces.has(expression.expression.text) &&
      navigationNames.has(expression.name.text));
}

export function typedDiagnostics(project, requested, getConfig) {
  const { ts, checker, program, components } = project;
  const resolved = resolvedPathType(checker);
  const result = [];
  for (const fileName of requested) {
    const component = components.get(fileName + ".__oxvelte.ts");
    const sourceFile = program.getSourceFile(component?.virtual ?? fileName);
    if (!sourceFile) continue;
    const source = component?.source ?? fs.readFileSync(fileName, "utf8");
    const config = getConfig(fileName);
    const level = (rule) => severity(config.rules?.[rule]);
    const report = (node, rule, message, allowInterior = false) => {
      if (level(rule) === "off") return;
      const start = node.getStart(sourceFile),
        end = node.getEnd();
      let span = component ? component.mapper.span(start, end) : [start, end];
      if (!span && component && allowInterior) {
        let first = start,
          last = end;
        while (first < last && component.mapper.offset(first) === undefined) first++;
        while (last > first && component.mapper.offset(last - 1) === undefined) last--;
        if (first < last) span = component.mapper.span(first, last);
      }
      if (span) result.push(diagnostic(fileName, source, ...span, rule, message, level(rule)));
    };
    const navActive = level(NAV_RULE) !== "off" && !!resolved;
    const propsActive = component && level(PROPS_RULE) !== "off";
    if (!navActive && !propsActive) continue;
    const isNavCandidate = navActive ? navigationCandidates(ts, sourceFile) : () => false;
    const navOptions = Array.isArray(config.rules?.[NAV_RULE])
      ? (config.rules[NAV_RULE][1] ?? {})
      : {};
    const propsOptions = Array.isArray(config.rules?.[PROPS_RULE])
      ? (config.rules[PROPS_RULE][1] ?? {})
      : {};
    visitTs(ts, sourceFile, (node) => {
      if (propsActive) checkProps(project, sourceFile, node, component, report, propsOptions);
      if (!navActive || !ts.isCallExpression(node)) return;
      const ref = isNavCandidate(node.expression)
        ? importReference(ts, checker, node.expression)
        : null;
      if (
        ref &&
        ref[0] === "$app/navigation" &&
        ["goto", "pushState", "replaceState"].includes(ref[1]) &&
        node.arguments.length
      ) {
        const option = "ignore" + ref[1][0].toUpperCase() + ref[1].slice(1);
        if (
          !navOptions[option] &&
          !permittedNavigation(ts, checker, resolved, node.arguments[0], ref[1])
        ) {
          report(
            node.arguments[0],
            NAV_RULE,
            "Unexpected " + ref[1] + "() call without resolve().",
          );
        }
      }
      // The generated element calls preserve the original href expression's
      // lexical context, including snippet and each-block variable types.
      if (
        !component ||
        navOptions.ignoreLinks ||
        !ts.isPropertyAccessExpression(node.expression) ||
        !ts.isIdentifier(node.expression.expression) ||
        node.expression.expression.text !== "svelteHTML" ||
        node.expression.name.text !== "createElement" ||
        !node.arguments[0] ||
        !ts.isStringLiteralLike(node.arguments[0]) ||
        node.arguments[0].text !== "a" ||
        !node.arguments[1] ||
        !ts.isObjectLiteralExpression(node.arguments[1])
      )
        return;
      const props = node.arguments[1].properties;
      const rel = props.find(
        (p) => ts.isPropertyAssignment(p) && propertyName(ts, p.name) === "rel",
      );
      if (rel && isExternalRel(ts, checker, rel.initializer)) return;
      const href = props.find(
        (p) => ts.isPropertyAssignment(p) && propertyName(ts, p.name) === "href",
      );
      if (href && !permittedNavigation(ts, checker, resolved, href.initializer, "href")) {
        // Static href strings may be wrapped in synthetic backticks; report at
        // the original attribute's mapped name if the expression is unmapped.
        report(href.initializer, NAV_RULE, "Unexpected href link without resolve().", true);
      }
    });
  }
  return result;
}
