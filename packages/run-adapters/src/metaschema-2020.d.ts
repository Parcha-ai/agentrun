// The JSON Schema 2020-12 meta-schema check, compiled ahead of time: scripts/build-metaschema.mjs writes
// dist/metaschema-2020.js after tsc. Ajv's standalone validate function: true when `schema` is valid 2020-12, and
// `errors` says where it is not.
import type { ErrorObject } from "ajv";

declare const validate: ((schema: unknown) => boolean) & { errors?: ErrorObject[] | null };
export default validate;
