import ts from "typescript";
import { lineOf } from "./utils.js";

const NAMED_DECLARATION_KINDS = {
  [ts.SyntaxKind.InterfaceDeclaration]: "interface",
  [ts.SyntaxKind.TypeAliasDeclaration]: "type",
  [ts.SyntaxKind.ClassDeclaration]: "class",
  [ts.SyntaxKind.FunctionDeclaration]: "function",
  [ts.SyntaxKind.EnumDeclaration]: "enum",
  [ts.SyntaxKind.ModuleDeclaration]: "namespace",
};

const RECOGNIZED_CALLEES = new Set(["expectTypeOf", "expectType"]);

function resolveAlias(checker, symbol) {
  let sym = symbol;
  while (sym && sym.flags & ts.SymbolFlags.Alias) {
    const next = checker.getAliasedSymbol(sym);
    /* node:coverage ignore next */
    if (!next || next === sym) break;
    sym = next;
  }
  return sym;
}

export function collectDeclarations(sourceFile, checker, includeAugmentation = false, countNamespaceMembers = false) {
  const out = new Map();

  const add = (sym, nameText, kind, lineNode) => {
    /* node:coverage ignore next */
    if (!sym) return;
    const resolved = resolveAlias(checker, sym);
    if (!out.has(resolved)) {
      out.set(resolved, {
        symbol: resolved,
        name: nameText,
        kind,
        line: lineOf(sourceFile, lineNode)
      });
    }
  };

  // Members contributed by a `declare module "..."` augmentation block. The
  // wrapping namespace (e.g. `namespace Meteor`) is the pre-existing target, so
  // we descend through it without counting it and record each leaf member it
  // adds. Ambient members carry no explicit `export` modifier, so we count by
  // kind regardless of modifiers.
  const collectAugmented = (statements) => {
    for (const stmt of statements) {
      if (ts.isModuleDeclaration(stmt) && stmt.body) {
        if (stmt.body.statements) collectAugmented(stmt.body.statements);
        else if (stmt.body.kind === ts.SyntaxKind.ModuleDeclaration) collectAugmented([stmt.body]);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            add(checker.getSymbolAtLocation(decl.name), decl.name.getText(sourceFile), "augmentation", stmt);
          }
        }
      } else {
        const kind = NAMED_DECLARATION_KINDS[stmt.kind];
        if (kind && stmt.name && ts.isIdentifier(stmt.name)) {
          add(checker.getSymbolAtLocation(stmt.name), stmt.name.getText(sourceFile), "augmentation", stmt);
        }
      }
    }
  };

  const processStatements = (statements, insideNamespace = false) => {
    for (const stmt of statements) {
      // Module augmentation: `declare module "pkg" { ... }`. The block itself
      // carries no `export` modifier, but the members it adds ARE public
      // surface the package contributes — count them when opted in.
      if (
        includeAugmentation &&
        ts.isModuleDeclaration(stmt) &&
        stmt.name &&
        ts.isStringLiteral(stmt.name) &&
        stmt.body &&
        stmt.body.statements
      ) {
        collectAugmented(stmt.body.statements);
        continue;
      }

      if (ts.isExportDeclaration(stmt)) {
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            add(checker.getSymbolAtLocation(el.name), el.name.getText(sourceFile), "re-export", el);
          }
        }
        continue;
      }
      if (ts.isExportAssignment(stmt)) {
        add(checker.getSymbolAtLocation(stmt.expression), stmt.expression.getText(sourceFile), "default", stmt);
        continue;
      }

      const isExported = (ts.getCombinedModifierFlags(stmt) & ts.ModifierFlags.Export) !== 0;
      // Inside a namespace, members are accessible even without `export`
      // (in a .d.ts they're implicitly visible), so — when opted in — count
      // them too: they're real API. `_`-prefixed names are treated as internal
      // and skipped.
      const asNamespaceMember = countNamespaceMembers && insideNamespace && !isExported;
      if (!isExported && !asNamespaceMember) continue;

      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const nm = decl.name.getText(sourceFile);
          if (asNamespaceMember && nm.startsWith("_")) continue;
          add(checker.getSymbolAtLocation(decl.name), nm, "const", stmt);
        }
        continue;
      }

      const kind = NAMED_DECLARATION_KINDS[stmt.kind];
      if (kind && stmt.name && ts.isIdentifier(stmt.name)) {
        const nm = stmt.name.getText(sourceFile);
        if (!(asNamespaceMember && nm.startsWith("_"))) {
          add(checker.getSymbolAtLocation(stmt.name), nm, kind, stmt);
        }
      }
      // Descend into a namespace body. Members inside are marked so the
      // `--namespace-members` counting applies to them.
      if (stmt.kind === ts.SyntaxKind.ModuleDeclaration && stmt.body) {
        if (stmt.body.statements) {
          processStatements(stmt.body.statements, true);
        } else if (stmt.body.kind === ts.SyntaxKind.ModuleDeclaration) {
          processStatements([stmt.body], true);
        }
      }
    }
  };

  processStatements(sourceFile.statements);

  return out;
}

function resolveCandidateSymbols(checker, typeArg, valueArg) {
  const symbols = [];
  
  const addFromType = (type) => {
    /* node:coverage ignore next */
    if (!type) return;
    if (type.aliasSymbol) symbols.push(type.aliasSymbol);
    const s = type.getSymbol();
    if (s) symbols.push(s);
  };

  if (typeArg) {
    if (!ts.isTypeReferenceNode(typeArg)) {
      addFromType(checker.getTypeFromTypeNode(typeArg));
    } else {
      const nameNode = ts.isIdentifier(typeArg.typeName) ? typeArg.typeName : typeArg.typeName.right;
      const fullSym = checker.getSymbolAtLocation(nameNode);
      if (fullSym) symbols.push(fullSym);

      let leftmost = typeArg.typeName;
      while (leftmost && !ts.isIdentifier(leftmost)) {
        if (ts.isQualifiedName(leftmost)) leftmost = leftmost.left;
        else if (ts.isPropertyAccessExpression(leftmost)) leftmost = leftmost.expression;
        else { leftmost = null; break; }
      }
      if (leftmost) {
         const leftSym = checker.getSymbolAtLocation(leftmost);
         if (leftSym) symbols.push(leftSym);
      }
    }
  }

  if (valueArg) {
    addFromType(checker.getTypeAtLocation(valueArg));
    if (ts.isIdentifier(valueArg)) {
      const s = checker.getSymbolAtLocation(valueArg);
      if (s) symbols.push(s);
    } else if (ts.isPropertyAccessExpression(valueArg) && ts.isIdentifier(valueArg.name)) {
      // e.g. `expectTypeOf(Ns.member)` — credit both the member and its container.
      const memberSym = checker.getSymbolAtLocation(valueArg.name);
      if (memberSym) symbols.push(memberSym);
      let root = valueArg.expression;
      while (root && !ts.isIdentifier(root)) {
        if (ts.isPropertyAccessExpression(root)) root = root.expression;
        else { root = null; break; }
      }
      if (root) {
        const rootSym = checker.getSymbolAtLocation(root);
        if (rootSym) symbols.push(rootSym);
      }
    }
  }

  return symbols.map(s => resolveAlias(checker, s)).filter(Boolean);
}

export function collectAssertions(sourceFile, checker, declarationSymbols) {
  const covered = new Set();
  const unrecognized = [];

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      let calleeName = null;
      if (ts.isIdentifier(node.expression)) {
        calleeName = node.expression.text;
      } else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.name)) {
        calleeName = node.expression.name.text;
      }

      if (calleeName && RECOGNIZED_CALLEES.has(calleeName)) {
        const syms = resolveCandidateSymbols(checker, node.typeArguments?.[0], node.arguments?.[0]);
        let matched = false;
        for (const s of syms) {
          if (declarationSymbols.has(s)) {
            covered.add(s);
            matched = true;
          }
        }
        if (!matched) {
          unrecognized.push({
            line: lineOf(sourceFile, node),
            text: node.getText(sourceFile).slice(0, 120),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  ts.forEachChild(sourceFile, visit);
  return { covered, unrecognized };
}
