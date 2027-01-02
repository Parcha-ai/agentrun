#!/usr/bin/env node
// The CLI's command table, from the OpenAPI document the server serves: one entry per operation it offers, and the
// agentrun-cli skill from the same table (scripts/clients/skill.mjs): its SKILL.md and references/commands.md; its
// hand-written guides (GUIDES) are read, never written, and held to the same table. The
// TypeScript client's operations (scripts/clients/typescript.mjs) and the Python client's (scripts/clients/python.mjs) come
// from the same projection. No output carries a stamp of the whole document (a hash, a count): a change to one
// operation changes only that operation's lines, so two changes to different operations merge without a conflict, and
// --check proves each committed output is the generator's, byte for byte.
// From the same document, the console's API types (scripts/clients/types.mjs): apps/console/src/lib/api.generated.ts.
//   node scripts/generate-clients.mjs           write packages/agentrun/lib/commands.generated.mjs, the skill,
//                                               packages/client/src/operations.generated.ts,
//                                               python/agentrun/_generated.py and the console's types
//   node scripts/generate-clients.mjs --check   fail when a committed file is not the document's, or the skill or one
//                                               of its guides names a command or flag the CLI does not have
// It reads the built server (packages/serve/dist), so it runs after the build. --out, --skill (the skill's folder),
// --client (the TypeScript client's file), --python (the Python client's file), --types (the console's types),
// --resources and --document (a document as JSON, in place of the built server's) name other files.
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ALL, FLAGS, WAIT } from '../packages/agentrun/lib/follow.mjs';
import { LOCAL } from '../packages/agentrun/lib/local.mjs';
import { allCommands, recipeProblems, referenceText, skillText } from './clients/skill.mjs';
import { pythonProblems, pythonText } from './clients/python.mjs';
import { clientProblems, clientText } from './clients/typescript.mjs';
import { typesOf, typesText } from './clients/types.mjs';
import { isMain } from './is-main.mjs';
import { offered } from './clients/offered.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const OUTPUT = 'packages/agentrun/lib/commands.generated.mjs';
const RESOURCES = 'scripts/clients/resources.json';
const SKILL = 'packages/agentrun/skills/agentrun-cli';
const CLIENT = 'packages/client/src/operations.generated.ts';
const PYTHON = 'python/agentrun/_generated.py';
const TYPES = 'apps/console/src/lib/api.generated.ts';
// Words the launcher keeps for itself or for the server it starts, and the CLI's own commands of one word, which take
// any word after them as their argument: no command may begin with one.
const RESERVED = ['api', 'connect', 'help', 'import', 'reset-password', ...LOCAL.filter(({ command }) => command.length === 1).map(({ command }) => command[0])];
// The CLI's hand-written commands: none may be a generated one too.
const HAND = { flags: FLAGS, all: ALL, wait: WAIT, local: LOCAL };
// The audiences an operation may be for (packages/serve/src/audience.ts AUDIENCES).
const AUDIENCES = ['customer', 'owner', 'machine', 'operator'];
const SCALAR = ['string', 'number', 'integer', 'boolean'];
const GLOBAL_FLAGS = ['base-url', 'data', 'body', 'body-type', 'help'];
const REPEATED = 'Give the flag once for each value: all are sent, in the order given.';
// Headers the CLI sets itself.
const OWN_HEADERS = ['authorization', 'content-type', 'accept'];
const METHODS = ['get', 'put', 'post', 'patch', 'delete'];

/** The document as the built server serves it, its turned-off operations marked as the server marks them. */
export async function servedDocument() {
  const dist = (file) => import(pathToFileURL(resolve(root, 'packages/serve/dist', file)).href);
  await dist('quiet-sqlite-warning.js');
  const [{ openapiDocument }, { ROUTES }] = await Promise.all([dist('openapi.js'), dist('server.js')]);
  return openapiDocument((operationId) => ROUTES.find((route) => route.name === operationId)?.capability);
}

/** JSON with every object's keys sorted, so two values compare by their content and not their key order. */
export const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value !== null && typeof value === 'object' ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  : JSON.stringify(value);

const kebab = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase();
// The CLI's flag for a field, as cli.mjs names it.
const flagOf = (name) => name.replace(/_/g, '-').toLowerCase();

function deref(doc, node) {
  for (let depth = 0; node && typeof node.$ref === 'string' && depth < 20; depth++) {
    node = node.$ref.slice(2).split('/').reduce((at, key) => at?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], doc);
  }
  return node;
}

/** A schema as a flag reads it: its type and its enum, nothing else. A choice of one string enum and objects (a run's
 *  `learning`: "use" or `{settings}`) reads as that enum: the flag takes the word, and an object goes in --body. */
function shapeOf(doc, schema) {
  const s = deref(doc, schema) ?? {};
  const choices = (s.oneOf ?? []).map((choice) => deref(doc, choice) ?? {});
  const words = choices.filter((choice) => Array.isArray(choice.enum) && choice.enum.every((v) => typeof v === 'string'));
  if (s.type === undefined && s.enum === undefined && words.length === 1 && choices.every((choice) => choice === words[0] || choice.type === 'object')) return { type: null, enum: words[0].enum };
  return { type: s.type ?? null, enum: Array.isArray(s.enum) ? s.enum : null };
}

/** A shape's flag type, when one value on the command line can hold it: a scalar type, or an enum of strings. */
function flagType(shape) {
  if (shape.enum?.every((v) => typeof v === 'string')) return { type: 'string', enum: shape.enum };
  const types = (Array.isArray(shape.type) ? shape.type : [shape.type]).filter((type) => type !== 'null');
  return types.length === 1 && SCALAR.includes(types[0]) ? { type: types[0] } : undefined;
}

// A description's first paragraph, its hard-wrapped lines joined: its first line alone can stop mid-sentence.
const firstLine = (text) => (text ?? '').trim().split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ');

/** CLI fields of an object body. Closed object alternatives with a shared, required string discriminator can share
 *  scalar flags when each branch parses that field the same way. The server still validates the selected branch;
 *  branch-only fields are optional in the CLI. Other unions stay a whole --body instead of guessing their shape. */
function bodyProperties(doc, schema) {
  const property = (name, raw, required) => {
    const value = deref(doc, raw);
    return { name, ...shapeOf(doc, value), ...(value?.const !== undefined ? { const: value.const } : {}), required, description: firstLine(value?.description) };
  };
  if (!schema?.oneOf || schema.properties || schema.allOf || schema.anyOf)
    return Object.entries(schema?.properties ?? {}).map(([name, value]) => property(name, value, schema.required?.includes(name) ?? false));
  const variants = schema.oneOf.map(variant => deref(doc, variant));
  if (!variants.length || variants.some(variant => variant?.type !== 'object' || variant.additionalProperties !== false || !variant.properties || variant.oneOf || variant.anyOf || variant.allOf)) return [];
  // A closed empty alternative permits workflow control without a payload.
  // Preserve the other form's flags, all optional until a field is supplied.
  const named = variants.filter(variant => Object.keys(variant.properties).length);
  if (variants.length === 2 && named.length === 1) {
    return bodyProperties(doc, named[0]).map(field => ({ ...field, branchRequired: field.required, required: false }));
  }
  const discriminated = Object.keys(variants[0].properties).some(name => {
    if (!variants.every(variant => variant.required?.includes(name))) return false;
    const seen = new Set();
    return variants.every(variant => {
      const field = deref(doc, variant.properties[name]);
      const values = typeof field?.const === 'string' ? [field.const] : field?.enum;
      if (!Array.isArray(values) || !values.length || values.some(value => typeof value !== 'string')) return false;
      if (values.some(value => seen.has(value))) return false;
      for (const value of values) seen.add(value);
      return true;
    });
  });
  if (!discriminated) return [];
  return [...new Set(variants.flatMap(variant => Object.keys(variant.properties)))].flatMap(name => {
    const rows = variants.filter(variant => Object.hasOwn(variant.properties, name) && variant.properties[name] !== false)
      .map(variant => property(name, variant.properties[name], variant.required?.includes(name) ?? false));
    if (!rows.length) return [];
    const shapes = rows.map(row => {
      const values = row.const !== undefined ? [row.const] : row.enum;
      return values?.length && values.every(value => typeof value === 'string')
        ? { type: 'string', enum: values } : { type: row.type, enum: row.enum };
    });
    const parsers = shapes.map(flagType);
    let shape;
    if (parsers.every(parser => parser && parser.type === parsers[0].type)) {
      shape = { type: parsers[0].type, enum: shapes.every(row => row.enum) ? [...new Set(shapes.flatMap(row => row.enum))] : null };
    } else if (shapes.every(row => canonical(row) === canonical(shapes[0]))) shape = shapes[0];
    else return [];
    const required = rows.length === variants.length && rows.every(row => row.required);
    const fixed = rows.length === variants.length && rows[0].const !== undefined && rows.every(row => canonical(row.const) === canonical(rows[0].const));
    return [{ name, ...shape, ...(fixed ? { const: rows[0].const } : {}), required,
      description: rows.every(row => row.description === rows[0].description) ? rows[0].description : '' }];
  });
}
const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json$/;
const COMPONENT = '#/components/schemas/';
// The JSON Schema types the client's types are made of, and the keywords that shape a value beyond them.
const SCHEMA_TYPES = ['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'];
const UNTYPED = ['prefixItems', 'patternProperties', 'dependentSchemas', 'dependentRequired', 'unevaluatedProperties', 'unevaluatedItems', 'contains', '$dynamicRef'];

/** A schema as a type reads it: its structure only (type, enum, const, properties, required, items, additional
 *  properties, oneOf, anyOf, allOf), no description or bound, so a change of wording changes no type. A component it
 *  names is inlined, marked with its name, so the projection holds every type whole and a client can name it. */
function typeOf(doc, schema) {
  if (schema === true || schema === undefined || schema === null) return {};
  if (schema === false) return { not: {} };
  if (typeof schema.$ref === 'string' && !schema.$ref.startsWith(COMPONENT)) throw new Error(`generate-clients: a type cannot follow ${schema.$ref}, a reference outside ${COMPONENT}`);
  const name = typeof schema.$ref === 'string' && schema.$ref.startsWith(COMPONENT) ? schema.$ref.slice(COMPONENT.length) : undefined;
  const s = deref(doc, schema) ?? {};
  // A keyword that shapes the value beyond what a client's type is made of fails here, loudly, never dropped: a type
  // without it would be wrong. A keyword that only narrows (if/then/else, not, pattern, bounds) leaves the type wider.
  const shaping = UNTYPED.find((keyword) => s[keyword] !== undefined);
  if (shaping) throw new Error(`generate-clients: the client's types cannot express ${shaping}${name ? ` (in ${name})` : ''}; teach typeOf and scripts/clients/typescript.mjs to`);
  const types = (Array.isArray(s.type) ? s.type : s.type === undefined ? [] : [s.type]).filter((type) => !SCHEMA_TYPES.includes(type));
  if (types.length) throw new Error(`generate-clients: the client's types know no type ${types.join(', ')}${name ? ` (in ${name})` : ''}`);
  // Project the message condition into the two client types. The CLI reads the original scalar fields.
  if (name === 'MessageCreate' && s.if?.required?.includes('answers')) {
    const { answers, ...plain } = s.properties;
    const { content, said, ...answer } = s.properties;
    const branch = (name, properties, required) => ({ name, ...typeOf(doc, { type: 'object', additionalProperties: false, properties, required }) });
    return { oneOf: [
      branch(name, plain, s.else.required),
      branch('QuestionAnswerCreate', { ...answer, ...s.then.properties }, [...s.if.required, ...s.then.required]),
    ] };
  }
  const out = name ? { name } : {};
  for (const key of ['type', 'enum', 'const', 'required', 'x-agentrun-python-preserve-object']) if (s[key] !== undefined) out[key] = s[key];
  if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([key, value]) => [key, typeOf(doc, value)]));
  if (s.additionalProperties !== undefined) out.additionalProperties = typeof s.additionalProperties === 'boolean' ? s.additionalProperties : typeOf(doc, s.additionalProperties);
  if (s.items !== undefined) out.items = typeOf(doc, s.items);
  for (const key of ['oneOf', 'anyOf', 'allOf']) if (Array.isArray(s[key])) out[key] = s[key].map((part) => typeOf(doc, part));
  return out;
}

/** The type of an operation's JSON answers, one per success status that has one; null when none is JSON. */
function answerOf(doc, op) {
  const types = Object.entries(op.responses ?? {}).filter(([status]) => /^2/.test(status)).flatMap(([, response]) => Object.entries(deref(doc, response)?.content ?? {}).filter(([type]) => JSON_TYPE.test(type)).map(([, media]) => typeOf(doc, media.schema)));
  const distinct = [...new Map(types.map((type) => [canonical(type), type])).values()];
  return distinct.length === 0 ? null : distinct.length === 1 ? distinct[0] : { oneOf: distinct };
}

/** What each item of a list parameter is; undefined for one that is no list. A list is a query parameter whose schema is
 *  an array, unless it says `explode: false` (one value, comma-separated): every client sends it once for each value. */
function itemsOf(doc, p) {
  const schema = deref(doc, p.schema) ?? {};
  return p.in === 'query' && p.explode !== false && [schema.type].flat().includes('array') ? shapeOf(doc, schema.items) : undefined;
}

/** What the clients are made of, and all of it: per operation, its route, names, parameters, request body (its types,
 *  top-level fields and its JSON schema's type), success answers' media types and JSON type, and whether the server turns
 *  it off. Every generated file's header holds this projection's hash, so a change elsewhere in the document (a
 *  description) leaves them as they are. */
export function operationsOf(doc) {
  const found = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op?.operationId) continue;
      const params = new Map();
      for (const raw of [...(item.parameters ?? []), ...(op.parameters ?? [])]) {
        const p = deref(doc, raw);
        const items = itemsOf(doc, p);
        params.set(`${p.in} ${p.name}`, { name: p.name, in: p.in, required: p.required === true, ...shapeOf(doc, p.schema), ...(items ? { items } : {}), description: firstLine(p.description) });
      }
      const body = deref(doc, op.requestBody);
      const media = body?.content?.['application/json'];
      const schema = deref(doc, media?.schema);
      // The JSON body's first documented example (an OpenAPI 3.1 media type's examples, else its example).
      const example = Object.values(media?.examples ?? {}).map((e) => deref(doc, e)?.value).find((value) => value !== undefined) ?? media?.example;
      found.push({
        operationId: op.operationId, method: method.toUpperCase(), path, tags: op.tags ?? [], summary: op.summary ?? firstLine(op.description),
        unsupported: op['x-agentrun-serve-unsupported'] !== undefined, parameters: [...params.values()],
        // It writes a secret (the document marks a field of its body x-agentrun-secret, or the operation whole): the CLI,
        // which holds only the token, has no command for it; the clients keep its method.
        writesSecret: op['x-agentrun-secret'] === true || marksSecret(doc, op.requestBody),
        // It works only from the owner's browser (the document marks it x-agentrun-browser-only, with why): an MCP
        // sign-in's start, whose callback needs the cookie its answer sets there. No command and no client method.
        browserOnly: typeof op['x-agentrun-browser-only'] === 'string',
        // It shipped taking (path parameters, options) before it had any query or header parameter (the document marks it
        // x-agentrun-options-second, with why): the TypeScript client keeps that call, options second, beside the new one.
        optionsSecond: typeof op['x-agentrun-options-second'] === 'string',
        // Who it is for (x-agentrun-audience: customer, owner, machine or operator): the map's `emit` says which the clients
        // and the CLI are made for (clients/offered.mjs).
        audience: op['x-agentrun-audience'],
        body: body === undefined ? null : {
          required: body.required === true, types: Object.keys(body.content ?? {}),
          properties: bodyProperties(doc, schema),
          type: schema === undefined ? null : typeOf(doc, body.content['application/json'].schema),
          ...(example !== undefined ? { example } : {}),
        },
        answers: Object.entries(op.responses ?? {}).filter(([status]) => /^2/.test(status)).flatMap(([, response]) => Object.keys(deref(doc, response)?.content ?? {})),
        answer: answerOf(doc, op),
        // It also documents 204 (no body): a client's answer is the body or nothing, never the body alone.
        ...(Object.hasOwn(op.responses ?? {}, '204') ? { noContent: true } : {}),
        // The headers a success answers with, as the document declares them (ETag, Location): a client returns the ones
        // a later request needs, an ETag for If-Match.
        answerHeaders: [...new Set(Object.entries(op.responses ?? {}).filter(([status]) => /^2/.test(status)).flatMap(([, response]) => Object.keys(deref(doc, response)?.headers ?? {})))].sort(),
      });
    }
  }
  return found;
}

/** Whether `node` (in `doc`, each $ref followed once) marks a field `x-agentrun-secret: true`: as the server's
 *  markedOperations (packages/serve/src/secret-writes.ts) reads the marks; a test holds the two to the same operations. */
function marksSecret(doc, node, seen = new Set()) {
  if (node === null || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  if (!Array.isArray(node)) {
    if (node['x-agentrun-secret'] === true) return true;
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/')) {
      let target = doc;
      for (const part of node.$ref.slice(2).split('/')) target = target && typeof target === 'object' ? target[part] : undefined;
      if (marksSecret(doc, target, seen)) return true;
    }
  }
  return Object.values(node).some((value) => marksSecret(doc, value, seen));
}

/** The string fields of a body schema, each as its path of property names; `*` stands for any key of a map
 *  (additionalProperties), whose every value a body may name as it likes. */
function stringPaths(doc, schema, path = [], seen = new Set()) {
  const s = deref(doc, schema);
  if (!s || typeof s !== 'object' || seen.has(s)) return [];
  seen = new Set([...seen, s]);
  const found = [...['oneOf', 'anyOf', 'allOf'].flatMap((key) => (s[key] ?? []).flatMap((part) => stringPaths(doc, part, path, seen)))];
  const types = Array.isArray(s.type) ? s.type : [s.type];
  if (types.includes('string') || s.enum?.some((v) => typeof v === 'string')) found.push(path);
  for (const [name, property] of Object.entries(s.properties ?? {})) found.push(...stringPaths(doc, property, [...path, name], seen));
  if (s.additionalProperties && typeof s.additionalProperties === 'object') found.push(...stringPaths(doc, s.additionalProperties, [...path, '*'], seen));
  // A list's items: `[]`, each of them, which a public field may name (`scopes.[]`), unlike a map's values.
  if (s.items && typeof s.items === 'object' && !Array.isArray(s.items)) found.push(...stringPaths(doc, s.items, [...path, '[]'], seen));
  return found;
}

/** What is wrong with the map's public fields (the string fields of a secret body that are no secret, which the CLI
 *  leaves in what it prints): one that is not a secret body's, or not one of its body's string fields by its full path,
 *  or one under a map, whose values are always secrets. */
export function publicFieldProblems(doc, map) {
  const problems = [];
  for (const [id, fields] of Object.entries(map.publicFields ?? {})) {
    if (!map.secretBody.includes(id)) problems.push(`${RESOURCES} names public fields of ${id}, whose body is no secret body`);
    let schema;
    for (const item of Object.values(doc.paths ?? {})) for (const method of METHODS) if (item[method]?.operationId === id) schema = deref(doc, item[method].requestBody)?.content?.['application/json']?.schema;
    const paths = new Set(stringPaths(doc, schema).filter((path) => !path.includes('*')).map((path) => path.join('.')));
    for (const field of fields) if (!paths.has(field)) problems.push(`${RESOURCES} names ${id}'s public field ${field}, which is not a string field of its body (by its full path, under no map)`);
  }
  return problems;
}

/** An operation's command: the map's name, else its tag and its operationId. */
export const commandOf = (op, map) => map.commands[op.operationId] ?? [op.tags[0] ?? 'api', kebab(op.operationId)];

/** What is wrong with the map against the operations: a name used twice, a name inside another, a reserved word, an
 *  entry (a name, a secret body, an omitted operation, a file path parameter, a help line) for an operation or a parameter the
 *  document no longer has. */
export function problemsOf(ops, map) {
  const ids = new Set(ops.map((op) => op.operationId));
  const problems = [];
  for (const id of [...Object.keys(map.commands), ...map.secretBody, ...Object.keys(map.omit), ...Object.keys(map.multiSegment), ...Object.keys(map.summaries ?? {}), ...(map.machineKept ?? []), ...(map.rawBody ?? [])]) {
    if (!ids.has(id)) problems.push(`${RESOURCES} names ${id}, which the document has no operation for`);
  }
  // A rawBody operation sends --body as its bytes by default (cli.mjs defaultTypeOf), so it must take a raw type too.
  for (const op of ops.filter((o) => (map.rawBody ?? []).includes(o.operationId) && !(o.body?.types ?? []).some((type) => type === '*/*' || type === 'application/octet-stream'))) problems.push(`${RESOURCES} sends ${op.operationId}'s --body raw, and it takes no raw body`);
  // Each operation says who it is for, so `emit` decides what the clients and the CLI are made for: none is left
  // unplaced, and machineKept holds machine operations alone, the ones the clients had before a breaking release drops them.
  if (map.emit !== undefined) {
    for (const op of ops.filter((o) => !AUDIENCES.includes(o.audience))) problems.push(`${op.operationId} says no audience the generator knows (x-agentrun-audience: ${AUDIENCES.join(', ')}): ${op.audience ?? 'none'}`);
    for (const audience of map.emit) if (!AUDIENCES.includes(audience)) problems.push(`${RESOURCES} emits ${audience}, which is no audience`);
    for (const op of ops.filter((o) => (map.machineKept ?? []).includes(o.operationId) && o.audience !== 'machine')) problems.push(`${RESOURCES} keeps ${op.operationId} as a machine operation, which the document says is ${op.audience}'s`);
    for (const op of ops.filter((o) => map.omit[o.operationId] !== undefined && !map.emit.includes(o.audience))) problems.push(`${RESOURCES} omits ${op.operationId}, which its audience (${op.audience}) leaves out already`);
  }
  // An operation that writes a secret is left out of the CLI by its mark, never by hand: omitting it would drop its client
  // method too. Its name in the map stays, as the client's method's.
  for (const op of ops.filter((o) => o.writesSecret && map.omit[o.operationId] !== undefined)) problems.push(`${RESOURCES} omits ${op.operationId}, which writes a secret and is left out of the CLI by its mark already; omitting it drops its client method`);
  for (const [id, fill] of Object.entries(map.bodyFill ?? {})) {
    const op = ops.find((o) => o.operationId === id);
    if (!op) problems.push(`${RESOURCES} names ${id}, which the document has no operation for`);
    else for (const [name, value] of Object.entries(fill)) {
      const property = op.body?.properties.find((p) => p.name === name);
      if (!property) problems.push(`${RESOURCES} fills ${id}'s body field ${name}, which its body does not have`);
      else if (property.const !== undefined && canonical(property.const) !== canonical(value)) problems.push(`${RESOURCES} fills ${id}'s body field ${name} with another value than its const`);
    }
  }
  for (const [id, name] of Object.entries(map.multiSegment)) {
    const op = ops.find((o) => o.operationId === id);
    if (op && !op.path.includes(`{${name}}`)) problems.push(`${RESOURCES} names ${id}'s path parameter ${name}, which its route ${op.path} does not have`);
  }
  const byName = new Map();
  for (const op of ops.filter((o) => !o.writesSecret)) {
    const command = commandOf(op, map);
    const name = command.join(' ');
    if (byName.has(name)) problems.push(`${byName.get(name)} and ${op.operationId} are both "${name}"`);
    byName.set(name, op.operationId);
    if (RESERVED.includes(command[0])) problems.push(`${op.operationId} begins with "${command[0]}", a word the launcher keeps`);
  }
  for (const name of byName.keys()) {
    if (byName.has(name.split(' ')[0]) && name.includes(' ')) problems.push(`"${name.split(' ')[0]}" is a command and a group of commands (${name})`);
  }
  for (const { command } of [HAND.wait, ...HAND.local]) {
    if (byName.has(command.join(' '))) problems.push(`${byName.get(command.join(' '))} is "${command.join(' ')}", a command the CLI writes by hand`);
  }
  return problems;
}

/** The table: one entry per operation the server offers, sorted by command. */
export function commandsOf(ops, map) {
  const entries = [];
  for (const op of ops) {
    // An operation that writes a secret has no command: the CLI holds only the token, which the server refuses on it.
    if (!offered(op, map) || op.browserOnly || op.writesSecret) continue;
    // A list's flag holds one value and is given once for each, which its help says.
    const flag = (p) => ({ name: p.name, ...(flagType(p.items ?? p) ?? { type: 'string' }), ...(p.items ? { list: true } : {}), required: p.required, description: p.items ? `${p.description} ${REPEATED}` : p.description });
    const query = op.parameters.filter((p) => p.in === 'query').map(flag);
    const taken = new Set([...GLOBAL_FLAGS, ...query.map((q) => flagOf(q.name))]);
    const headers = op.parameters.filter((p) => p.in === 'header' && !OWN_HEADERS.includes(p.name.toLowerCase()) && !taken.has(flagOf(p.name))).map(flag);
    for (const h of headers) taken.add(flagOf(h.name));
    const secretBody = map.secretBody.includes(op.operationId);
    const bodyFlags = secretBody ? [] : (op.body?.properties ?? []).flatMap((p) => {
      const type = flagType(p);
      return type && !taken.has(flagOf(p.name)) ? [{ name: p.name, ...type, required: p.required, description: p.description }] : [];
    });
    // What a body made of flags alone carries besides them: each required field the document fixes to one value (its
    // const), and what the map fills (an MCP request's id). A whole --body is sent as given.
    const bodyFill = secretBody ? {} : {
      ...Object.fromEntries((op.body?.properties ?? []).filter((p) => (p.required || p.branchRequired) && p.const !== undefined).map((p) => [p.name, p.const])),
      ...(map.bodyFill?.[op.operationId] ?? {}),
    };
    entries.push({
      command: commandOf(op, map), operationId: op.operationId, method: op.method, path: op.path,
      pathParams: [...op.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]),
      // The path parameters that are file paths, slashes kept: the rest are encoded whole.
      multiSegment: map.multiSegment[op.operationId] ? [map.multiSegment[op.operationId]] : [],
      // A secret body's string fields that are no secret, by their full path: every other one is cut from what is printed.
      ...(secretBody ? { publicFields: map.publicFields[op.operationId] ?? [] } : {}),
      query, headers, bodyFlags, ...(Object.keys(bodyFill).length ? { bodyFill } : {}), hasBody: op.body !== null, bodyRequired: op.body?.required === true, bodyTypes: op.body?.types ?? [], ...((map.rawBody ?? []).includes(op.operationId) ? { rawBody: true } : {}), secretBody,
      // A working body, as the document gives it: the command's help prints it as a --body to paste. Never a secret body's.
      ...(op.body?.example !== undefined && !secretBody ? { example: op.body.example } : {}),
      // A download: its answer is the file's bytes, written as received.
      raw: op.answers.length > 0 && !op.answers.includes('application/json'),
      // The CLI's own help line where the map gives one (summaries): the contract's summary is vendored and kept as it is.
      summary: map.summaries?.[op.operationId] ?? op.summary,
    });
  }
  return entries.sort((a, b) => a.command.join(' ').localeCompare(b.command.join(' ')));
}

/** The console's types, made of the document's shapes (typesOf). */
export const consoleTypesText = (doc) => typesText(typesOf(doc));

/** The skill's guides written by hand, by their path under its folder: never generated, and held to the CLI as SKILL.md is. */
const GUIDES = ['references/limits.md', 'references/scheduled-report.md'];

/** The skill's files, by their path under its folder, and what its text and its guides name that the CLI does not have. */
export function skillFiles(ops, map) {
  const commands = allCommands(commandsOf(ops, map), HAND);
  const skill = skillText(commands);
  const guides = GUIDES.flatMap((file) => recipeProblems(commands, readFileSync(join(root, SKILL, file), 'utf8')).map((problem) => `${file}: ${problem}`));
  return { files: { 'SKILL.md': skill, 'references/commands.md': referenceText(commands) }, problems: [...recipeProblems(commands, skill), ...guides] };
}

/** The routes whose body is a secret, offered or omitted: what the CLI's raw call guards. */
const secretRoutesOf = (ops, map) => ops.filter((op) => !op.unsupported && map.secretBody.includes(op.operationId))
  .map((op) => ({ operationId: op.operationId, method: op.method, path: op.path, publicFields: map.publicFields[op.operationId] ?? [] }))
  .sort((a, b) => a.operationId.localeCompare(b.operationId));

export function tableText(ops, map) {
  return [
    '// Generated by scripts/generate-clients.mjs from the server\'s OpenAPI document. Do not edit: run node scripts/generate-clients.mjs.',
    `export const COMMANDS = ${JSON.stringify(commandsOf(ops, map), null, 2)};`,
    '',
    '// Every route whose body carries a secret, a command\'s or one with no command (omitted): a raw `api` call to one never',
    '// takes its body from the command line, and what it prints has the body\'s values cut, its public fields kept.',
    `export const SECRET_ROUTES = ${JSON.stringify(secretRoutesOf(ops, map), null, 2)};`,
    '',
  ].join('\n');
}

// TypeScript allows fields from either union member together unless the other member excludes them with never.
function forTypeScript(op) {
  if (op.operationId !== 'sendMessage' || op.body?.type?.oneOf?.[1]?.name !== 'QuestionAnswerCreate') return op;
  const copy = structuredClone(op);
  const [plain, answer] = copy.body.type.oneOf;
  plain.properties.answers = { not: {} };
  answer.properties.content = answer.properties.said = { not: {} };
  return copy;
}

async function main() {
  const { values } = parseArgs({ options: { check: { type: 'boolean' }, out: { type: 'string' }, skill: { type: 'string' }, client: { type: 'string' }, python: { type: 'string' }, resources: { type: 'string' }, document: { type: 'string' }, types: { type: 'string' } } });
  const map = { secretBody: [], omit: {}, multiSegment: {}, publicFields: {}, bodyFill: {}, rawBody: [], ...JSON.parse(await readFile(resolve(root, values.resources ?? RESOURCES), 'utf8')) };
  const doc = values.document ? JSON.parse(await readFile(resolve(values.document), 'utf8')) : await servedDocument();
  const ops = operationsOf(doc);
  const problems = [...problemsOf(ops, map), ...publicFieldProblems(doc, map), ...clientProblems(ops, map, commandOf), ...pythonProblems(ops, map, commandOf)];
  if (problems.length) {
    console.error(`The command map does not fit the document:\n${problems.map((p) => `  ${p}`).join('\n')}`);
    process.exitCode = 1;
    return;
  }
  const skill = skillFiles(ops, map);
  if (skill.problems.length) {
    console.error(`The skill's template does not fit the CLI:\n${skill.problems.map((p) => `  ${p}`).join('\n')}\nFix the template in scripts/clients/skill.mjs, or the guide a line names (under ${SKILL}).`);
    process.exitCode = 1;
    return;
  }
  const outputs = [[values.out ?? OUTPUT, tableText(ops, map)], ...Object.entries(skill.files).map(([file, text]) => [join(values.skill ?? SKILL, file), text]), [values.client ?? CLIENT, clientText(ops.map(forTypeScript), map, commandOf)], [values.python ?? PYTHON, pythonText(ops, map, commandOf)], [values.types ?? TYPES, consoleTypesText(doc)]];
  if (values.check) {
    const stale = [];
    for (const [file, text] of outputs) if (await readFile(resolve(root, file), 'utf8').catch(() => '') !== text) stale.push(file);
    if (stale.length) {
      console.error(`${stale.join(', ')} ${stale.length === 1 ? 'is' : 'are'} not the server's document's; run node scripts/generate-clients.mjs`);
      process.exitCode = 1;
      return;
    }
    console.log('The CLI command table, its skill, the TypeScript and Python clients\' operations and the console\'s API types match the server\'s OpenAPI document');
  } else {
    for (const [file, text] of outputs) {
      await mkdir(dirname(resolve(root, file)), { recursive: true });
      await writeFile(resolve(root, file), text);
      console.log(`Generated ${file}`);
    }
  }
}

if (isMain(import.meta)) await main();
