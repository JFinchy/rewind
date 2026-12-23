/**
 * Per-function value flow for the interprocedural pass. A callee is named only
 * when it is one function declaration, or one `const` function, that nothing
 * assigns to; anything that could dispatch elsewhere stays unresolved.
 */

import ts from 'typescript';
import type { AdapterExtractContext, FlowCall, FlowFunction, FlowValue } from '@rewind/map-builder';
import { createImportResolver } from './paths.js';

type Declared = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;

const EMPTY: FlowValue = { params: [], calls: [], unresolved: [] };

function union(values: readonly FlowValue[]): FlowValue {
  const merge = <T extends number | string>(key: keyof FlowValue) =>
    [...new Set(values.flatMap((v) => v[key] as readonly T[]))].sort();
  return {
    params: merge<number>('params'),
    calls: merge<number>('calls'),
    unresolved: merge<string>('unresolved'),
  };
}

const unknown = (reason: string): FlowValue => ({ ...EMPTY, unresolved: [reason] });

/**
 * The constructs whose effect on values the walk below accounts for. A body
 * holding any other is never `complete`, so a construct nobody thought of
 * cannot pass for one that moves nothing. Tokens, types and literals apart.
 */
const MODELLED: ReadonlySet<ts.SyntaxKind> = new Set([
  // Statements and declarations.
  ts.SyntaxKind.Block,
  ts.SyntaxKind.EmptyStatement,
  ts.SyntaxKind.ExpressionStatement,
  ts.SyntaxKind.VariableStatement,
  ts.SyntaxKind.VariableDeclarationList,
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.ObjectBindingPattern,
  ts.SyntaxKind.ArrayBindingPattern,
  ts.SyntaxKind.BindingElement,
  ts.SyntaxKind.OmittedExpression,
  ts.SyntaxKind.ReturnStatement,
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.SwitchStatement,
  ts.SyntaxKind.CaseBlock,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.DefaultClause,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.BreakStatement,
  ts.SyntaxKind.ContinueStatement,
  ts.SyntaxKind.LabeledStatement,
  ts.SyntaxKind.TryStatement,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.DebuggerStatement,
  // Expressions.
  ts.SyntaxKind.CallExpression,
  ts.SyntaxKind.PropertyAccessExpression,
  ts.SyntaxKind.ElementAccessExpression,
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.SatisfiesExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.TypeAssertionExpression,
  ts.SyntaxKind.AwaitExpression,
  ts.SyntaxKind.TypeOfExpression,
  ts.SyntaxKind.VoidExpression,
  ts.SyntaxKind.PrefixUnaryExpression,
  ts.SyntaxKind.PostfixUnaryExpression,
  ts.SyntaxKind.BinaryExpression,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.TemplateExpression,
  ts.SyntaxKind.TemplateSpan,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.SpreadAssignment,
  ts.SyntaxKind.SpreadElement,
]);

/** Parentheses and casts, none of which changes what is run. */
function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)
    ? unwrap(node.expression)
    : node;
}

function createProgram(ctx: AdapterExtractContext, files: readonly string[]): ts.Program {
  const root = '/repo/';
  const resolver = createImportResolver(ctx.files, ctx.readFile);
  const sources = new Map(
    files.map((f) => [`${root}${f}`, ts.createSourceFile(`${root}${f}`, ctx.readFile(f), ts.ScriptTarget.Latest, true)]),
  );
  const host: ts.CompilerHost = {
    getSourceFile: (name) => sources.get(name),
    getDefaultLibFileName: () => 'lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => root,
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => sources.has(name),
    readFile: (name) => sources.get(name)?.text,
    resolveModuleNameLiterals: (literals, containingFile) =>
      literals.map((literal) => {
        const found = resolver.resolve(containingFile.slice(root.length), literal.text);
        return {
          resolvedModule:
            found !== null && sources.has(`${root}${found}`)
              ? { resolvedFileName: `${root}${found}`, extension: ts.Extension.Ts, isExternalLibraryImport: false }
              : undefined,
        };
      }),
  };
  return ts.createProgram([...sources.keys()], { noLib: true, noEmit: true, types: [] }, host);
}

export function extractFlows(
  ctx: AdapterExtractContext,
  files: readonly string[],
): readonly FlowFunction[] {
  const program = createProgram(ctx, files);
  const checker = program.getTypeChecker();
  const sourceFiles = files.map((f) => program.getSourceFile(`/repo/${f}`)!);
  const pathOf = (file: ts.SourceFile) => file.fileName.slice('/repo/'.length);

  const resolved = (node: ts.Node): ts.Symbol | undefined => {
    const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  };

  // Every name anything assigns to, in any file.
  const assigned = new Set<ts.Symbol>();
  const markAssigned = (target: ts.Node) => {
    if (ts.isIdentifier(target)) {
      const symbol = resolved(target);
      if (symbol !== undefined) assigned.add(symbol);
    } else if (!ts.isPropertyAccessExpression(target) && !ts.isElementAccessExpression(target)) {
      ts.forEachChild(target, markAssigned);
    }
  };
  const isAssignment = (node: ts.Node): ts.Expression | undefined => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      return node.left;
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      return node.operand;
    }
    return ts.isDeleteExpression(node) ? node.expression : undefined;
  };
  const scan = (node: ts.Node) => {
    const target = isAssignment(node);
    if (target !== undefined) markAssigned(target);
    if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      markAssigned(node.initializer);
    }
    ts.forEachChild(node, scan);
  };
  sourceFiles.forEach(scan);

  const functionName = (fn: Declared): ts.Identifier | undefined => {
    if (ts.isFunctionDeclaration(fn)) return fn.name;
    const parent = fn.parent;
    return ts.isVariableDeclaration(parent) &&
      ts.isIdentifier(parent.name) &&
      (ts.getCombinedNodeFlags(parent) & ts.NodeFlags.Const) !== 0
      ? parent.name
      : undefined;
  };
  const isDeclared = (node: ts.Node): node is Declared =>
    (ts.isFunctionDeclaration(node) && node.body !== undefined) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node);
  /** The statement an entry point's line is that of. */
  const anchor = (fn: Declared): ts.Node =>
    ts.isFunctionDeclaration(fn) ? fn : fn.parent.parent.parent;
  const positionOf = (node: ts.Node) => {
    const file = node.getSourceFile();
    const at = file.getLineAndCharacterOfPosition(node.getStart(file));
    return { line: at.line + 1, column: at.character + 1 };
  };
  const idOf = (fn: Declared) => {
    const { line, column } = positionOf(fn);
    return `${pathOf(fn.getSourceFile())}:${String(line)}:${String(column)}`;
  };

  const calleeOf = (expression: ts.Expression): string | null => {
    let name: ts.Identifier;
    if (ts.isIdentifier(expression)) name = expression;
    else if (
      ts.isPropertyAccessExpression(expression) &&
      ts.isIdentifier(expression.name) &&
      ts.isIdentifier(expression.expression) &&
      checker.getSymbolAtLocation(expression.expression)?.declarations?.every(ts.isNamespaceImport)
    ) {
      name = expression.name;
    } else return null;
    const symbol = resolved(name);
    const [declaration, ...others] = symbol?.declarations ?? [];
    if (symbol === undefined || declaration === undefined || others.length > 0 || assigned.has(symbol)) {
      return null;
    }
    const fn = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
    return fn !== undefined && isDeclared(fn) && functionName(fn) !== undefined ? idOf(fn) : null;
  };

  const nameText = (expression: ts.Expression): string => {
    if (ts.isIdentifier(expression)) return expression.text;
    if (expression.kind === ts.SyntaxKind.ThisKeyword) return 'this';
    if (ts.isPropertyAccessExpression(expression)) {
      const owner = nameText(expression.expression);
      return owner === '<expression>' ? owner : `${owner}.${expression.name.text}`;
    }
    return '<expression>';
  };

  const analyze = (fn: Declared, symbol: string): FlowFunction => {
    const calls: FlowCall[] = [];
    const returns: FlowValue[] = [];
    const unresolved: { line: number; reason: string }[] = [];
    const callIndex = new Map<ts.Node, number>();
    const paramOf = new Map<ts.Symbol, number>();
    const flag = (node: ts.Node, reason: string) => unresolved.push({ line: positionOf(node).line, reason });

    // A `this` annotation is not a parameter any argument fills.
    const parameters = fn.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'));
    /** Declared more than once, so no one declaration says what it holds. */
    const redeclared = (symbol: ts.Symbol | undefined) => (symbol?.declarations?.length ?? 0) > 1;

    const bind = (name: ts.BindingName, index: number) => {
      if (ts.isIdentifier(name)) {
        const bound = checker.getSymbolAtLocation(name);
        if (bound !== undefined) paramOf.set(bound, index);
        return;
      }
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) bind(element.name, index);
      }
    };
    parameters.forEach((p, i) => {
      if (p.initializer !== undefined) flag(p, 'a default value is not followed');
      bind(p.name, i);
    });

    const resolving = new Set<ts.Symbol>();
    const valueOfName = (name: ts.Identifier): FlowValue => {
      const bound = resolved(name);
      if (bound === undefined) return EMPTY;
      if (redeclared(bound)) return unknown(`${name.text} is declared more than once`);
      if (assigned.has(bound)) return unknown(`${name.text} is reassigned`);
      const param = paramOf.get(bound);
      if (param !== undefined) return { ...EMPTY, params: [param] };
      let declaration: ts.Node | undefined = bound.declarations?.[0];
      if (declaration === undefined || declaration.pos < fn.pos || declaration.end > fn.end ||
          declaration.getSourceFile() !== fn.getSourceFile()) {
        // Outside every function it holds no parameter; inside an outer one it may.
        const captured = declaration !== undefined && ts.findAncestor(declaration.parent, ts.isFunctionLike);
        return captured ? unknown(`${name.text} is captured from an enclosing function`) : EMPTY;
      }
      while (ts.isBindingElement(declaration)) declaration = declaration.parent.parent;
      if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) {
        return unknown(`${name.text} is bound in a way that is not followed`);
      }
      if (resolving.has(bound)) return EMPTY;
      resolving.add(bound);
      const value = valueOf(declaration.initializer);
      resolving.delete(bound);
      return value;
    };

    const callValue = (node: ts.CallExpression): FlowValue => {
      let index = callIndex.get(node);
      if (index === undefined) {
        const target = unwrap(node.expression);
        // After a spread no argument's position is known, so none is followed.
        const spread = node.arguments.some(ts.isSpreadElement);
        const callee = spread ? null : calleeOf(target);
        let receiver: FlowValue | undefined;
        if (callee === null) {
          // What is called on or, when it is no plain method, what is called.
          if (ts.isPropertyAccessExpression(target)) receiver = valueOf(target.expression);
          else receiver = valueOf(target);
          if (!ts.isIdentifier(target) && !ts.isPropertyAccessExpression(target) &&
              !ts.isElementAccessExpression(target)) {
            flag(node, 'this callee is not followed');
          }
        }
        const args = node.arguments.map((a) =>
          ts.isSpreadElement(a)
            ? union([valueOf(a.expression), unknown('a spread argument is not followed')])
            : valueOf(a),
        );
        if (spread) flag(node, 'a spread argument is not followed');
        index = calls.length;
        callIndex.set(node, index);
        calls.push({
          ...positionOf(node),
          callee,
          name: nameText(target),
          args,
          ...(receiver !== undefined ? { receiver } : {}),
        });
      }
      return { ...EMPTY, calls: [index] };
    };

    const valueOf = (node: ts.Expression): FlowValue => {
      if (ts.isIdentifier(node)) return valueOfName(node);
      if (ts.isLiteralExpression(node) || node.kind === ts.SyntaxKind.TrueKeyword ||
          node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword) {
        return EMPTY;
      }
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
          ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node) || ts.isTypeOfExpression(node) ||
          ts.isPrefixUnaryExpression(node) || ts.isTypeAssertionExpression(node)) {
        return valueOf('operand' in node ? node.operand : node.expression);
      }
      if (ts.isPropertyAccessExpression(node)) return valueOf(node.expression);
      if (ts.isElementAccessExpression(node)) {
        return union([valueOf(node.expression), valueOf(node.argumentExpression)]);
      }
      if (ts.isBinaryExpression(node) && isAssignment(node) === undefined) {
        return union([valueOf(node.left), valueOf(node.right)]);
      }
      if (ts.isConditionalExpression(node)) {
        valueOf(node.condition);
        return union([valueOf(node.whenTrue), valueOf(node.whenFalse)]);
      }
      if (ts.isTemplateExpression(node)) return union(node.templateSpans.map((s) => valueOf(s.expression)));
      if (ts.isArrayLiteralExpression(node)) {
        return union(node.elements.map((e) => valueOf(ts.isSpreadElement(e) ? e.expression : e)));
      }
      if (ts.isObjectLiteralExpression(node)) {
        return union(
          node.properties.map((p) =>
            ts.isPropertyAssignment(p)
              ? valueOf(p.initializer)
              : ts.isShorthandPropertyAssignment(p)
                ? valueOfName(p.name)
                : ts.isSpreadAssignment(p)
                  ? valueOf(p.expression)
                  : unknown('a method or accessor in an object is not followed'),
          ),
        );
      }
      if (ts.isCallExpression(node)) return callValue(node);
      return unknown('an expression is not followed');
    };

    const visit = (node: ts.Node) => {
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) {
        flag(node, 'a nested function or class is not followed');
        return;
      }
      // Declarations of types alone run nothing.
      // `f(x)<T>` counts as a type node, yet it evaluates its expression.
      const typeOnly = ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node);
      if (typeOnly || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
      if (node.kind > ts.SyntaxKind.LastToken && !MODELLED.has(node.kind)) {
        flag(node, 'a construct is not followed');
      }
      if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Using) !== 0) {
        flag(node, 'a `using` declaration calls a dispose method');
      }
      if (ts.isBindingElement(node) && node.initializer !== undefined) {
        flag(node, 'a default value is not followed');
      }
      if (ts.isComputedPropertyName(node)) flag(node, 'a computed key is not followed');
      if (
        (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) &&
        ts.isIdentifier(node.name) &&
        redeclared(checker.getSymbolAtLocation(node.name))
      ) {
        flag(node, `${node.name.text} is declared more than once`);
      }
      if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
        flag(node, ts.isVariableDeclarationList(node.initializer) ? 'a loop binding is not followed' : 'an assignment can move a value');
      }
      if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
        flag(node, 'a caught value is not followed');
      }
      if (ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isWithStatement(node)) {
        flag(node, 'a nested scope is not followed');
      }
      // However it is reached or wrapped, naming it is enough.
      if (ts.isIdentifier(node) && (node.text === 'eval' || node.text === 'Function')) {
        flag(node, 'evaluated text is not followed');
      }
      if (ts.isIdentifier(node) && node.text === 'arguments') flag(node, '`arguments` is not followed');
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
        flag(node, 'markup is not followed');
      }
      if (isAssignment(node) !== undefined) flag(node, 'an assignment can move a value');
      if (ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
        flag(node, 'a construction or tagged template is not followed');
      }
      if (ts.isCallExpression(node)) callValue(node);
      if (ts.isReturnStatement(node) && node.expression !== undefined) returns.push(valueOf(node.expression));
      if (ts.isYieldExpression(node) || ts.isThrowStatement(node)) {
        flag(node, 'a thrown or yielded value is not followed');
      }
      ts.forEachChild(node, visit);
    };
    if (!ts.isArrowFunction(fn) && fn.asteriskToken !== undefined) flag(fn, 'a generator is not followed');
    // Patterns in the parameter list can hold defaults and computed keys too.
    parameters.forEach((p) => visit(p.name));
    const body = fn.body!;
    if (ts.isBlock(body)) visit(body);
    else {
      visit(body);
      returns.push(valueOf(body));
    }

    return {
      id: idOf(fn),
      symbol,
      file: pathOf(fn.getSourceFile()),
      line: positionOf(anchor(fn)).line,
      params: parameters.map((p, i) => (ts.isIdentifier(p.name) ? p.name.text : `#${String(i)}`)),
      rest: fn.parameters.at(-1)?.dotDotDotToken !== undefined,
      calls,
      returns: union(returns),
      unresolved,
    };
  };

  const functions: FlowFunction[] = [];
  const collect = (node: ts.Node) => {
    if (isDeclared(node)) {
      const name = functionName(node);
      if (name !== undefined) functions.push(analyze(node, name.text));
    }
    ts.forEachChild(node, collect);
  };
  sourceFiles.forEach(collect);
  return functions;
}
