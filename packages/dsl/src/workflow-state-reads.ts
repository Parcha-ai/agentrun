import { isRecord } from "./record.js";
import { negated, unusedImageTokens } from "./workflow-predicate-diagnostics.js";
import type { ValidationCode } from "./workflow.js";

type StateReadInputs = {
  reachability: { readonly available: ReadonlySet<string>; readonly unknowable: boolean } | null;
  typedOutputs: ReadonlyMap<string, Record<string, unknown>>;
  reached: (key: string) => boolean;
  ptrOf: (path: string) => string;
  fail: (code: ValidationCode, path: string, message: string) => void;
  unreached: (code: ValidationCode, path: string, message: string) => void;
};

export function stateReadChecks({ reachability, typedOutputs, reached, ptrOf, fail, unreached }: StateReadInputs) {
  const checkTypedPath = (dotted: string, at: string, node: string): void => {
    if (!reachability || reachability.unknowable) return;
    const [head, ...tail] = dotted.split(".");
    let schema: any = typedOutputs.get(head);
    for (const segment of tail) {
      if (!schema || typeof schema !== "object" || schema.$ref || schema.anyOf || schema.oneOf || schema.allOf || schema.if) return;
      if (schema.type === "array") {
        // Tuple prefixes have different item contracts; leave them to runtime validation.
        if (!/^\d+$/.test(segment) || schema.prefixItems || Array.isArray(schema.items)) return;
        schema = schema.items;
      } else if (schema.type === "object") {
        if (Object.hasOwn(schema.properties ?? {}, segment)) schema = schema.properties[segment];
        else {
          if (schema.additionalProperties === false && !schema.patternProperties) unreached("STATE_PATH_EXCLUDED", node, `${at}: state path "${dotted}" is excluded by the upstream schema at "${head}"; check the producer's as key and declared properties`);
          return;
        }
      } else return;
    }
  };
  /** The schema a typed producer declares at `dotted`, through objects' declared properties only. */
  const schemaAt = (dotted: string): Record<string, unknown> | undefined => {
    const [head, ...tail] = dotted.split(".");
    let schema: unknown = typedOutputs.get(head);
    for (const segment of tail) schema = isRecord(schema) && schema.type === "object" && isRecord(schema.properties) && Object.hasOwn(schema.properties, segment) ? schema.properties[segment] : undefined;
    return isRecord(schema) ? schema : undefined;
  };

  // A mechanical predicate reads one state key; when no input key or earlier node writes it, the guard can never fire.
  const checkPredicateHead = (pred: unknown, label: string, path: string, field: string, produced?: ReadonlySet<string>): void => {
    pred = negated(pred);
    if (!reachability || reachability.unknowable || !pred || typeof pred !== "object") return;
    const has = (key: string): boolean => produced ? produced.has(key) : reached(key);
    const { predicate, path: at, key, pages } = pred as { predicate?: unknown; path?: unknown; key?: unknown; pages?: unknown };
    // quote_missing reads its pages too: a page no input key or earlier node writes holds no text, so every quote misses.
    if (predicate === "quote_missing" && Array.isArray(pages)) for (const page of pages) {
      if (typeof page !== "string" || !page.trim()) continue;
      const head = page.split(".")[0];
      if (!has(head)) unreached("STATE_PATH_UNPRODUCED", ptrOf(path), `${path} (${label}): ${field}.pages reads "${page}" but no input key or earlier node produces "${head}"; every quote would miss`);
    }
    const read = predicate === "no_new_items" ? key : predicate === "ask" ? undefined : at;
    if (typeof read !== "string" || !read.trim()) return;
    const head = read.split(".")[0];
    if (!has(head)) unreached("STATE_PATH_UNPRODUCED", ptrOf(path), `${path} (${label}): ${field} reads "${read}" but no input key or earlier node produces "${head}"; the guard can never fire`);
    else if (!produced) checkTypedPath(read, `${path} (${label}) ${field}`, ptrOf(path));
  };
  const checkInterpolations = (value: unknown, label: string, path: string): void => {
    if (!reachability || reachability.unknowable || value === undefined) return;
    for (const m of JSON.stringify(value).matchAll(/\{([a-zA-Z0-9_.$]+)\}/g)) {
      // Runtime tries a literal state.* property before the optional prefix alias.
      // When both namespaces may exist, do not reject either possible resolution.
      if (m[1].startsWith("state.") && reached("state")) continue;
      const head = (m[1].startsWith("state.") ? m[1].slice(6) : m[1]).split(".")[0];
      if (!reached(head)) unreached("STATE_PATH_UNPRODUCED", ptrOf(path), `${path} (${label}): interpolates {${m[1]}} but no upstream node produces "${head}"`);
      else checkTypedPath(m[1].startsWith("state.") ? m[1].slice(6) : m[1], `${path} (${label})`, ptrOf(path));
    }
  };
  const checkRequires = (node: { label: string; requires?: unknown }, path: string): void => {
    if (node.requires === undefined) return;
    if (!Array.isArray(node.requires) || node.requires.some((p) => typeof p !== "string" || !p.trim())) { fail("NODE_FIELD_INVALID", ptrOf(path), `${path} (${node.label}): requires must be non-empty state paths`); return; }
    if (!reachability || reachability.unknowable) return;
    for (const required of node.requires as string[]) {
      const head = String(required).split(".")[0];
      if (!reached(head)) {
        unreached("STATE_PATH_UNPRODUCED", ptrOf(path), `${path} (${node.label}): requires "${required}" but no upstream node produces it; state here has only: ${[...reachability.available].join(", ")}`);
      } else checkTypedPath(required, `${path} (${node.label}) requires`, ptrOf(path));
    }
  };
  const checkItemsPath = (node: { label: string; itemsPath: string }, path: string): void => {
    if (!reachability || reachability.unknowable || !node.itemsPath) return;
    const head = node.itemsPath.split(".")[0];
    if (!reached(head)) unreached("STATE_PATH_UNPRODUCED", ptrOf(path), `${path} (${node.label}): itemsPath "${node.itemsPath}" has no upstream producer; read the value under the producing node's as key (or its label when as is omitted)`);
    else checkTypedPath(node.itemsPath, `${path} (${node.label}) itemsPath`, ptrOf(path));
  };

  const checkStateMap = (map: unknown, label: string, path: string, field = "state"): void => {
    if (map === undefined) return;
    if (!isRecord(map)) { fail("NODE_FIELD_INVALID", ptrOf(path), `${path} (${label}): ${field} must be an object map of what the questions see`); return; }
    checkInterpolations(map, label, path);
  };
  /** A decision node's images: each reference is interpolated as a state value is, so its paths must be produced upstream;
   *  with `texts`, each token must appear in one of them. */
  const checkImages = (images: unknown, label: string, path: string, texts?: unknown[]): void => {
    if (!isRecord(images)) return;
    checkInterpolations(images, label, path);
    if (texts) for (const token of unusedImageTokens(images, texts)) fail("NODE_FIELD_INVALID", ptrOf(path), `${path} (${label}): images token ${JSON.stringify(token)} appears in neither the node's state nor its questions; write it where the image belongs`);
  };

  return {
    checkTypedPath, schemaAt, checkPredicateHead, checkInterpolations, checkRequires, checkItemsPath, checkStateMap, checkImages,
  };
}
