import { parse, type Node, type ObjectExpression } from "acorn";

/** The patch keys a code step's source names. `closed` says it can write no other key. */
export type CodeOutput = { keys: string[]; closed: boolean };

const OPEN: CodeOutput = { keys: [], closed: false };

/** Reads the keys from the object literals the function returns, never by executing a sample. Only an arrow whose body is
 * the literal can be closed: a block can also assign to the state it receives. */
export function codeOutput(code: string): CodeOutput {
  try {
    const program = parse(`(${code})`, { ecmaVersion: "latest" });
    const [statement] = program.body;
    if (program.body.length !== 1 || statement?.type !== "ExpressionStatement") return OPEN;
    const fn = statement.expression;
    if ((fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") || fn.async || fn.generator) return OPEN;
    if (fn.body.type === "ObjectExpression") return literalOutput(fn.body);
    if (fn.body.type !== "BlockStatement") return OPEN;
    return { keys: returnsIn(fn.body.body).flatMap((literal) => literalOutput(literal).keys), closed: false };
  } catch {
    // Syntax errors belong to the runtime's own parser. A newer syntax is opaque here.
    return OPEN;
  }
}

/** A spread or a computed property may add any key beside the named ones. */
function literalOutput(literal: ObjectExpression): CodeOutput {
  const keys: string[] = [];
  let closed = true;
  for (const field of literal.properties) {
    if (field.type !== "Property" || field.computed || field.method || field.kind !== "init") { closed = false; continue; }
    const key = field.key.type === "Identifier" ? field.key.name : field.key.type === "Literal" ? String(field.key.value) : undefined;
    // JSON serialization can replace the entire patch.
    if (key === undefined || key === "toJSON" || key === "__proto__") return OPEN;
    keys.push(key);
  }
  return { keys, closed };
}

// A nested function or class has its own returns.
const OWN_RETURNS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ClassDeclaration", "ClassExpression"]);

/** The object literals this function's own `return` statements give. */
function returnsIn(node: unknown): ObjectExpression[] {
  if (Array.isArray(node)) return node.flatMap(returnsIn);
  if (!node || typeof node !== "object" || OWN_RETURNS.has((node as Node).type)) return [];
  if ((node as Node).type === "ReturnStatement") {
    const { argument } = node as { argument?: Node | null };
    return argument?.type === "ObjectExpression" ? [argument as ObjectExpression] : [];
  }
  return Object.values(node).flatMap(returnsIn);
}
