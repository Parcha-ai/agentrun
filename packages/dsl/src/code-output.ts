import { parse } from "acorn";

/** A closed set of possible patch keys, never inferred by executing a sample. Other expressions
 * (including a spread or a computed property) may return arbitrary keys. */
export function codeOutputKeys(code: string): string[] | undefined {
  try {
    const program = parse(`(${code})`, { ecmaVersion: "latest" });
    const [statement] = program.body;
    if (program.body.length !== 1 || statement?.type !== "ExpressionStatement") return;
    const fn = statement.expression;
    if (fn.type !== "ArrowFunctionExpression" || fn.async || fn.body.type !== "ObjectExpression") return;
    const keys: string[] = [];
    for (const field of fn.body.properties) {
      if (field.type !== "Property" || field.computed || field.method || field.kind !== "init") return;
      const key = field.key.type === "Identifier" ? field.key.name : field.key.type === "Literal" ? String(field.key.value) : undefined;
      // JSON serialization can replace the entire patch.
      if (key === undefined || key === "toJSON" || key === "__proto__") return;
      keys.push(key);
    }
    return keys;
  } catch {
    // Syntax errors belong to the runtime's own parser. A newer syntax is opaque here.
    return;
  }
}
