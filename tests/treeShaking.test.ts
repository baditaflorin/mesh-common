/**
 * package.json tells bundlers that importing a module of this library does
 * nothing by itself, so they may leave out every module an app does not use.
 * That saves about 95 KB (compressed) per app, and it is only safe while it
 * stays true: a module that does something on import would be dropped from
 * apps without any error.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function sources(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts") ? [path] : [];
  });
}

const DECLARATIONS = new Set([
  ts.SyntaxKind.ImportDeclaration,
  ts.SyntaxKind.ExportDeclaration,
  ts.SyntaxKind.ExportAssignment,
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.ModuleDeclaration,
  ts.SyntaxKind.VariableStatement,
]);

/** Calls that only build a value, so leaving them out changes nothing else. */
const BUILDS_A_VALUE = new Set([
  "createContext",
  "forwardRef",
  "memo",
  "Object.freeze",
  "new Set",
  "new Map",
  "new WeakMap",
  "new WeakSet",
  "new TextEncoder",
  "new TextDecoder",
  "boundedText", // interactiveArtifact.ts: returns a zod string
]);

/** `z` for `z.string().min(1)`: zod schemas are built by chains like this. */
function startOf(node: ts.Expression): string {
  let value = node;
  while (ts.isCallExpression(value) || ts.isPropertyAccessExpression(value)) {
    value = value.expression;
  }
  return value.getText();
}

/** The calls and assignments that happen while this value is being built. */
function doesMoreThanBuild(node: ts.Node): boolean {
  if (ts.isFunctionLike(node)) return false; // runs later, when someone calls it
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    const name = (ts.isNewExpression(node) ? "new " : "") + node.expression.getText();
    if (!BUILDS_A_VALUE.has(name) && startOf(node) !== "z") return true;
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true;
  }
  return ts.forEachChild(node, (child) => doesMoreThanBuild(child) || undefined) ?? false;
}

/** What would happen just by importing this file. */
function effectsOf(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (node: ts.Node) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart());
    found.push(`${path}:${line + 1} ${node.getText().split("\n")[0]}`);
  };
  for (const statement of file.statements) {
    if (!DECLARATIONS.has(statement.kind)) report(statement);
    if (ts.isImportDeclaration(statement) && !statement.importClause) {
      const from = (statement.moduleSpecifier as ts.StringLiteral).text;
      if (!from.endsWith(".css")) report(statement);
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const { initializer } of statement.declarationList.declarations) {
      if (initializer && doesMoreThanBuild(initializer)) report(statement);
    }
  }
  return found;
}

describe("unused modules can be left out of an app", () => {
  it("says so in package.json, and keeps the stylesheets", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.sideEffects).toEqual(["**/*.css"]);
  });

  it("is true: no module does anything just by being imported", () => {
    const files = [...sources("src"), ...sources("testing")];
    expect(files.length).toBeGreaterThan(50);
    const found = files.flatMap((f) => effectsOf(f, readFileSync(join(root, f), "utf8")));
    expect(found).toEqual([]);
  });

  it("would notice a module that does", () => {
    expect(effectsOf("a.ts", 'window.addEventListener("error", report);')).toHaveLength(1);
    expect(effectsOf("b.ts", 'import "./polyfill";')).toHaveLength(1);
    expect(effectsOf("c.ts", "export const stop = startWatching();")).toHaveLength(1);
    expect(effectsOf("d.ts", "export const all = new Set([register()]);")).toHaveLength(1);
    expect(effectsOf("e.ts", "export const n = (globalThis.seen = 1);")).toHaveLength(1);
    expect(
      effectsOf(
        "f.ts",
        'import "./styles.css";\nconst later = () => start();\n' +
          "export const s = Object.freeze({ a: z\n  .string().min(1), b: new Set() });",
      ),
    ).toEqual([]);
  });
});
