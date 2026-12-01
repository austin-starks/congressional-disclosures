import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const srcRoot = join(root, "packages", "congressional-disclosures", "src");

async function collectProdTsFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === "tests") continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectProdTsFiles(fullPath));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

function lineOf(sourceFile, position) {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

const files = await collectProdTsFiles(srcRoot);
const findings = [];

for (const file of files.sort()) {
  const content = await readFile(file, "utf8");
  const rel = relative(root, file);
  const sourceFile = ts.createSourceFile(file, content, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);

  const directiveMatch = /\/\/\s*@ts-(?:ignore|nocheck|expect-error)\b/g;
  for (const match of content.matchAll(directiveMatch)) {
    findings.push(`${rel}:${lineOf(sourceFile, match.index ?? 0)} forbidden ${match[0].trim()}`);
  }

  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      findings.push(`${rel}:${lineOf(sourceFile, node.getStart(sourceFile))} explicit 'any' is forbidden`);
    }
    if (
      ts.isAsExpression(node) &&
      ts.isAsExpression(node.expression) &&
      node.expression.type.kind === ts.SyntaxKind.UnknownKeyword
    ) {
      findings.push(`${rel}:${lineOf(sourceFile, node.getStart(sourceFile))} 'as unknown as' double cast is forbidden`);
    }
    if (node.kind === ts.SyntaxKind.DebuggerStatement) {
      findings.push(`${rel}:${lineOf(sourceFile, node.getStart(sourceFile))} debugger statement is forbidden`);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "console" &&
      node.expression.name.text === "log"
    ) {
      findings.push(`${rel}:${lineOf(sourceFile, node.getStart(sourceFile))} console.log is forbidden in library/CLI source`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

if (findings.length > 0) {
  for (const item of findings) process.stderr.write(`${item}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`lint passed (${files.length} production TypeScript files)\n`);
}
