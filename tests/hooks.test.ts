import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";

// Rules of hooks, statically: a component or custom hook must call the same
// hooks on every render. A hook after an early return (or inside a branch,
// loop or short-circuit) runs on some renders only, and React throws #310
// ("Rendered more hooks than during the previous render") the moment the
// skipped path turns taken, e.g. Swarm's loading return before its links memo.
const root = join(import.meta.dir, "..");
const files = [
  "index.client.tsx",
  ...readdirSync(join(root, "client")).filter((f) => /\.tsx?$/.test(f)).map((f) => `client/${f}`),
];

const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const hookName = (n: ts.Node): string | null => {
  if (!ts.isCallExpression(n)) return null;
  const e = n.expression;
  const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "";
  return /^use[A-Z]/.test(name) ? name : null;
};
/** Component (PascalCase) or hook (useX) name, from the declaration or the variable a memo()/forwardRef() wraps. */
const ownerName = (fn: ts.FunctionLikeDeclaration): string => {
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text;
  let p: ts.Node = fn.parent;
  while (ts.isCallExpression(p)) p = p.parent;
  return ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) ? p.name.text : "";
};
const CONDITIONAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);

function violations(rel: string): string[] {
  const sf = ts.createSourceFile(rel, readFileSync(join(root, rel), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const out: string[] = [];
  const checkOwner = (fn: ts.FunctionLikeDeclaration) => {
    const owner = ownerName(fn);
    if (!/^(use[A-Z]|[A-Z])/.test(owner) || !fn.body || !ts.isBlock(fn.body)) return;
    let earlyReturn: number | null = null;
    const scan = (n: ts.Node, why: string | null) => {
      if (isFn(n)) return; // callbacks are their own scope
      const hook = hookName(n);
      if (hook && why) out.push(`${rel}:${line(n)} ${owner} calls ${hook} ${why}`);
      let childWhy = why;
      if (!childWhy && (ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isSwitchStatement(n) || ts.isIterationStatement(n, false))) childWhy = "conditionally";
      if (!childWhy && ts.isBinaryExpression(n) && CONDITIONAL.has(n.operatorToken.kind)) childWhy = "conditionally";
      n.forEachChild((c) => {
        // An if's test and a short-circuit's left side always run.
        const always = (ts.isIfStatement(n) && c === n.expression) || (ts.isBinaryExpression(n) && c === n.left);
        scan(c, always ? why : childWhy);
      });
    };
    for (const s of fn.body.statements) {
      scan(s, earlyReturn === null ? null : `after the return on line ${earlyReturn}`);
      let r: ts.Node | undefined;
      const findReturn = (n: ts.Node) => { if (!r && !isFn(n)) { if (ts.isReturnStatement(n)) r = n; else n.forEachChild(findReturn); } };
      findReturn(s);
      if (earlyReturn === null && r) earlyReturn = line(r);
    }
  };
  const walk = (n: ts.Node) => {
    if (isFn(n)) checkOwner(n);
    n.forEachChild(walk);
  };
  walk(sf);
  return out;
}

test("client components and hooks call every hook unconditionally, before any return", () => {
  expect(files.length).toBeGreaterThan(1);
  expect(files.flatMap(violations)).toEqual([]);
});
