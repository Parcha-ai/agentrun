// A length rule read from fal's OpenAPI, for a fal endpoint billed per second that no rule in fal-price.ts names
// (NAMED_LENGTH, BY_INPUT_MEDIA, TALKING_HEADS, compose). A rule written by hand always wins; this one is derived only
// when the endpoint's input schema leaves one reading of the length fal bills:
//  - exactly one input field names the output's length in seconds: `duration`, a number or integer, or a string whose
//    every enum value is a count of seconds ("5", "10", "5s"); no other field whose name reads as a length (seconds,
//    frames, a *_ms) is there to set it instead;
//  - no field splits or extends the output past that length (multi_prompt, shots, segments, prompts, an extend or loop
//    flag, or any list of parts that each carry a length), and none asks for a count of outputs (num_* other than
//    num_inference_steps or num_steps, a count, a batch);
//  - no field is input media whose length fal could bill instead (video_url, audio_url, *_video_url, ...), except on a
//    text-to-video, image-to-video or text-to-audio endpoint, where media is a reference and the length is the output's;
//  - no setting that fal bills per-second models at their own rates by (generate_audio and other audio switches,
//    resolution, quality, mode, hdr, draft, voice control) can take more than one value, and no other field's
//    description says it changes the bill (billed, cost, price, charge, credits): get_pricing states one rate, and
//    Kling 2.6 Pro's $0.07 a second with audio off is $0.14 with it on (fal's model page, read 2026-12-08), which its
//    OpenAPI does not say.
// The job must then name the length (a job that leaves it to the model's default is not priced, as with NAMED_LENGTH),
// as one of the enum's values where there is an enum, within the schema's minimum and maximum, and whole where it is an
// integer. Anything else is unpriceable with words that say which condition failed; refusing is always safe.
// The same reading gives the endpoint's default image_size (falImageSizeDefaultOf): a job that names none, refused as
// unpriceable, is quoted once more with that size named in it (fal-gateway.ts falJob), so the size priced is the size made.
// And it gives the most a job of the endpoint can make (falWorstOf: its longest output, most outputs, largest image),
// which a job no input prices is held at where the operator leaves estimates on (fal-price.ts worstJob).
// The OpenAPI is fal's public one (no key), read on fal's own host over https with no redirect followed, under a byte
// cap and a deadline, and each endpoint's reading (a rule, or why none) is kept FAL_SCHEMA_TTL_MS. A read that fails is
// kept for no time: that job is unpriceable, and the next one reads again.
import { FETCH_USER_AGENT } from "./fetch-user-agent.js";
import { shownJson } from "./fal-shown.js";
import { falModelIdIssue } from "./fal-gateway-models.js";

/** fal's public queue OpenAPI, by endpoint (`?endpoint_id=<id>`). */
export const FAL_OPENAPI = "https://fal.ai/api/openapi/queue/openapi.json";
/** How long one endpoint's reading of its OpenAPI is kept, a rule or why there is none. */
export const FAL_SCHEMA_TTL_MS = 60 * 60_000;
/** The most endpoints whose readings are kept at once: past that the oldest goes. */
export const FAL_SCHEMA_CACHE_MAX = 500;
/** One deadline for reading an endpoint's OpenAPI. */
export const FAL_SCHEMA_TIMEOUT_MS = 15_000;
/** The largest OpenAPI document read (fal's run to about 10 KB). */
export const FAL_SCHEMA_MAX_BYTES = 1024 * 1024;

/** The field that names the length, the only one read. */
const LENGTH_FIELD = "duration";
/** Another field whose name reads as a length the output could take instead. */
const OTHER_LENGTH = /(^|_)(duration|durations|seconds|secs|length)(_|$)|^(num_)?frames$|^frame_count$|_ms$|_s$/;
/** Fields that split the output into parts, or extend or loop it past its length. */
const SPLITS = /^(multi_prompts?|prompts|shots?|segments?|scenes?|storyboard|keyframes|timeline|tracks|chunks?)$|extend|loop/;
/** Fields that ask for more than one output. */
const COUNTS = /^num_(?!(inference_)?steps$)|^n$|^count$|_count$|^batch(_size)?$|^variations?$|^samples$/;
/** Settings fal bills per-second models at their own rates by (Kling's and Veo's audio, resolution, voice control). */
const RATE_SETTINGS = /^(resolution|quality|mode|tier|model|model_version|rendering_speed|speed|hdr|draft|turbo(_mode)?|elements|voice_ids?|voice_control)$|(^|_)(audio|sound|speech|voice)$/;
/** Input media whose length fal could bill. */
const MEDIA = /^(video|audio)s?$|(^|_)(video|audio)_(urls?|files?)$/;
/** The categories whose input media is a reference, the length billed being the output's. */
const REFERENCE_CATEGORIES: ReadonlySet<string> = new Set(["text-to-video", "image-to-video", "text-to-audio"]);
/** Words in a field's description that say it changes the bill. */
const BILLING = /\b(bill(s|ed|ing)?|costs?|pric(e|es|ed|ing)|charge(s|d)?|credits?)\b/i;
/** A count of seconds as a string enum writes one. */
const SECONDS = /^\d+(\.\d+)?s?$/;

/** The length rule derived for an endpoint: `type`, the length field's JSON type; `values`, its enum where it has one;
 *  `minimum` and `maximum`, its bounds where the schema states them; `category`, the endpoint's as its OpenAPI names it. */
export type FalLengthRule = { field: typeof LENGTH_FIELD; type: "number" | "integer" | "string"; values?: readonly (string | number)[]; minimum?: number; maximum?: number; category?: string };
/** An endpoint's reading of its OpenAPI: a rule, or `why` none is derived, in words that complete "fal's OpenAPI for it ...". */
export type FalDerived = { rule: FalLengthRule } | { why: string };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const quoted = (text: string, most = 120) => JSON.stringify(text.length > most ? `${text.slice(0, most)}…` : text);

/** `schema` with a local $ref (#/components/schemas/<name>) followed, up to a few hops; undefined for a ref elsewhere or
 *  one that names nothing. */
function resolved(schema: unknown, schemas: Json, hops = 0): Json | undefined {
  if (!isObject(schema)) return undefined;
  if (typeof schema.$ref !== "string") return schema;
  const name = /^#\/components\/schemas\/([^/]+)$/.exec(schema.$ref)?.[1];
  if (!name || hops > 8 || !Object.hasOwn(schemas, name)) return undefined;
  return resolved(schemas[name], schemas, hops + 1);
}

/** A property's one type: itself, or the one non-null branch of an anyOf or oneOf; undefined for a union of more, or a
 *  branch that does not resolve. */
function oneType(schema: Json, schemas: Json): Json | undefined {
  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
  if (!union) return resolved(schema, schemas);
  const branches = union.map((branch) => resolved(branch, schemas));
  if (branches.some((branch) => branch === undefined)) return undefined;
  const typed = (branches as Json[]).filter((branch) => branch.type !== "null");
  return typed.length === 1 ? typed[0] : undefined;
}

/** How many values a setting can take: its enum's or const's, 2 for a boolean, else as many as it likes. */
function choices(schema: Json, schemas: Json): number {
  const field = oneType(schema, schemas);
  if (!field) return Number.POSITIVE_INFINITY;
  if (Object.hasOwn(field, "const")) return 1;
  if (Array.isArray(field.enum)) return field.enum.length;
  return field.type === "boolean" ? 2 : Number.POSITIVE_INFINITY;
}

/** Whether `schema` is a list whose items each carry a length (a list of shots, segments, keyframes). */
function partsWithLength(schema: Json, schemas: Json): boolean {
  const branches = [schema, ...(Array.isArray(schema.anyOf) ? schema.anyOf : []), ...(Array.isArray(schema.oneOf) ? schema.oneOf : [])].map((branch) => resolved(branch, schemas));
  return branches.some((branch) => {
    if (!branch || branch.type !== "array") return false;
    const items = resolved(branch.items, schemas);
    return isObject(items?.properties) && Object.keys(items.properties).some((name) => name === LENGTH_FIELD || OTHER_LENGTH.test(name));
  });
}

/** The input schema of `endpoint`'s submit request (POST /<endpoint>) in fal's OpenAPI `document`, its properties, the
 *  schemas its refs name and the endpoint's category; or why the document gives none. */
function submitInputOf(document: unknown, endpoint: string): { properties: [string, Json][]; schemas: Json; category?: string; required: string[]; open: boolean } | { why: string } {
  if (!isObject(document) || !isObject(document.paths)) return { why: "is not an OpenAPI document with paths" };
  const meta = isObject(document.info) && isObject(document.info["x-fal-metadata"]) ? document.info["x-fal-metadata"] : {};
  if (meta.endpointId !== undefined && meta.endpointId !== endpoint) return { why: `describes ${quoted(String(meta.endpointId))}, not this endpoint` };
  const category = typeof meta.category === "string" && meta.category ? meta.category : undefined;
  const schemas = isObject(document.components) && isObject(document.components.schemas) ? document.components.schemas : {};
  const submit = document.paths[`/${endpoint}`];
  const body = isObject(submit) && isObject(submit.post) && isObject(submit.post.requestBody) && isObject(submit.post.requestBody.content) ? submit.post.requestBody.content["application/json"] : undefined;
  const input = isObject(body) ? resolved(body.schema, schemas) : undefined;
  if (!input || !isObject(input.properties)) return { why: `states no input schema with properties for its submit request (POST /${endpoint})` };
  const properties = Object.entries(input.properties).filter((entry): entry is [string, Json] => isObject(entry[1]));
  const required = Array.isArray(input.required) ? input.required.filter((name): name is string => typeof name === "string") : [];
  // Open: the schema lets an input carry fields it does not name (additionalProperties true or a schema).
  const open = input.additionalProperties === true || isObject(input.additionalProperties);
  return { properties, schemas, ...(category ? { category } : {}), required, open };
}

/** The input fields an endpoint's submit request takes, as its OpenAPI states them: each field's name, whether it is
 *  required, its type and the start of its description; `open` where the schema lets an input carry fields it does not
 *  name. Or why the document states none. */
export type FalInputFields = { fields: { name: string; required: boolean; type?: string; about?: string }[]; open: boolean } | { why: string };

/** The most of a field's description the fields' words carry. */
const FIELD_ABOUT_MAX = 100;

/** The input fields fal's OpenAPI `document` gives `endpoint`'s submit request, or why it gives none. Pure, as
 *  falLengthRuleOf. */
export function falInputFieldsOf(document: unknown, endpoint: string): FalInputFields {
  const read = submitInputOf(document, endpoint);
  if ("why" in read) return read;
  const required = new Set(read.required);
  const fields = read.properties.map(([name, schema]) => {
    const shape = resolved(schema, read.schemas) ?? schema;
    const type = typeof shape.type === "string" ? shape.type : undefined;
    const text = typeof shape.description === "string" ? shape.description : typeof schema.description === "string" ? schema.description : "";
    const about = text.replace(/\s+/g, " ").trim();
    return { name, required: required.has(name), ...(type ? { type } : {}), ...(about ? { about: about.length > FIELD_ABOUT_MAX ? `${about.slice(0, FIELD_ABOUT_MAX - 1)}…` : about } : {}) };
  });
  return { fields, open: read.open };
}

/** The JSON schema of an endpoint's submit input, as fal's OpenAPI states it: its properties, the fields it requires and
 *  the components its references name, so a `#/components/schemas/...` reference reads from the schema itself. Or why the
 *  document states none. */
export type FalInputSchema = { schema: Record<string, unknown> } | { why: string };

/** The input schema fal's OpenAPI `document` gives `endpoint`'s submit request, or why it gives none. Pure, as
 *  falLengthRuleOf. A media run stages a named model's file fields by it where fal's catalog has no row for the model. */
export function falInputSchemaOf(document: unknown, endpoint: string): FalInputSchema {
  const read = submitInputOf(document, endpoint);
  if ("why" in read) return read;
  return { schema: { type: "object", properties: Object.fromEntries(read.properties), required: read.required, components: { schemas: read.schemas } } };
}

/** The field whose default size fal renders a job at when its input names none. */
const SIZE_FIELD = "image_size";

/** An endpoint's default image size as its OpenAPI states it: a preset's name (`square_hd`, `landscape_4_3`) or a width
 *  and height in whole pixels; or why it states none. */
export type FalSizeDefault = { size: string | { width: number; height: number } } | { why: string };

/** The default image_size fal's OpenAPI `document` gives `endpoint`'s submit request, or why it gives none. Pure, as
 *  falLengthRuleOf. fal renders a job whose input leaves image_size out at this size, and the defaults differ by model
 *  (FLUX.1's landscape_4_3, FLUX 3 Klein's square_hd; read 2026-12-09), so none is assumed. */
export function falImageSizeDefaultOf(document: unknown, endpoint: string): FalSizeDefault {
  const read = submitInputOf(document, endpoint);
  if ("why" in read) return read;
  const field = read.properties.find(([name]) => name === SIZE_FIELD)?.[1];
  if (!field) return { why: `gives its input no ${SIZE_FIELD} field` };
  const given = field.default;
  if (typeof given === "string" && given.trim() !== "") return { size: given };
  const whole = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;
  if (isObject(given) && whole(given.width) && whole(given.height)) return { size: { width: given.width, height: given.height } };
  return { why: given === undefined ? `states no default for its input's ${SIZE_FIELD}` : `states ${SIZE_FIELD}'s default as ${quoted(shownJson(given))}, neither a preset's name nor a width and height in whole pixels` };
}

/** The length rule fal's OpenAPI `document` for `endpoint` gives, or why it gives none. Pure: the document is read as
 *  data, and only its submit request (POST /<endpoint>) and the schemas it refers to. */
export function falLengthRuleOf(document: unknown, endpoint: string): FalDerived {
  const read = submitInputOf(document, endpoint);
  if ("why" in read) return read;
  const { properties, schemas, category } = read;

  const length = properties.find(([name]) => name === LENGTH_FIELD);
  if (!length) return { why: `gives its input no ${LENGTH_FIELD} field naming the length in seconds` };
  // Each condition over every other field in turn, so the words name the first condition that fails.
  const others = properties.filter(([name]) => name !== LENGTH_FIELD);
  const first = (test: (name: string, schema: Json) => boolean) => others.find(([name, schema]) => test(name, schema));
  const twice = first((name) => OTHER_LENGTH.test(name));
  if (twice) return { why: `gives its input ${twice[0]} beside ${LENGTH_FIELD}, which could set the length instead` };
  const split = first((name, schema) => SPLITS.test(name) || partsWithLength(schema, schemas));
  if (split) return { why: `gives its input ${split[0]}, which can split or extend the output past its ${LENGTH_FIELD}` };
  const count = first((name) => COUNTS.test(name));
  if (count) return { why: `gives its input ${count[0]}, which can ask for more than one output` };
  const media = category && REFERENCE_CATEGORIES.has(category) ? undefined : first((name) => MEDIA.test(name));
  if (media) return { why: `gives its input ${media[0]}, media whose length fal could bill, and its category is ${category ?? "not stated"} (input media is taken as a reference only on text-to-video, image-to-video and text-to-audio)` };
  const setting = first((name, schema) => RATE_SETTINGS.test(name) && choices(schema, schemas) > 1);
  if (setting) return { why: `gives its input ${setting[0]}, a setting fal bills per-second models at their own rates by (audio, resolution, quality, mode), and get_pricing states one rate` };
  const billed = others.flatMap(([name, schema]) => [schema.description, schema.title].filter((text): text is string => typeof text === "string" && BILLING.test(text)).map((words) => [name, words] as const))[0];
  if (billed) return { why: `says its input's ${billed[0]} changes the bill (${quoted(billed[1])}), and get_pricing states one rate` };

  const field = oneType(length[1], schemas);
  const type = field?.type;
  if (!field || (type !== "number" && type !== "integer" && type !== "string")) return { why: `types ${LENGTH_FIELD} as neither a number nor a string of seconds` };
  const values = Array.isArray(field.enum) ? (field.enum as unknown[]) : undefined;
  if (type === "string") {
    if (!values?.length) return { why: `types ${LENGTH_FIELD} as a string with no enum of seconds` };
    const odd = values.find((value) => typeof value !== "string" || !SECONDS.test(value.trim()) || !(Number.parseFloat(value) > 0));
    if (odd !== undefined) return { why: `lets ${LENGTH_FIELD} be ${shownJson(odd)}, which is not a count of seconds` };
  } else if (values) {
    const odd = values.find((value) => typeof value !== "number" || !Number.isFinite(value) || value <= 0);
    if (odd !== undefined) return { why: `lets ${LENGTH_FIELD} be ${shownJson(odd)}, which is not a count of seconds above 0` };
  }
  const bound = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  const minimum = bound(field.minimum);
  const maximum = bound(field.maximum);
  return {
    rule: {
      field: LENGTH_FIELD,
      type,
      ...(values ? { values: values as (string | number)[] } : {}),
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(category ? { category } : {}),
    },
  };
}

/** The most a job of an endpoint can make, as its OpenAPI's input schema bounds it (falWorstOf): what an estimate holds a
 *  job at when its own input can't price it (fal-price.ts worstJob). Each part is a bound or why there is none, in words
 *  that complete "fal's OpenAPI for it ...":
 *  - `seconds`: the longest output, its `duration` field's largest enum value or its maximum. None where another field
 *    could set the length instead (seconds, frames, a *_ms), split or extend the output other than by a list of parts
 *    that each name their length (`parts`: then the job's own parts are summed too, each at its named length or its
 *    field's most), or where input media fal could bill the length of is given (but on text-to-video, image-to-video and
 *    text-to-audio, whose media is a reference);
 *  - `outputs`: the most outputs, each count field's most multiplied (num_images, num_outputs, num_samples, max_images,
 *    ...): 1 where it has none, as fal makes one; none where a count field states no most;
 *  - `megapixels`: the largest image, in fal's megapixels, its image_size presets' and its width and height maxima's
 *    (or its own width and height fields'); none where a preset is not one fal states the pixels of, or a side has no most;
 *  - `rated`: a setting fal may bill at its own rate (audio, resolution, quality, mode: falLengthRuleOf's), or a field
 *    whose words say it changes the bill: get_pricing's one rate is then not known to be the job's;
 *  - `lengthSetting`: a field that sets the output's length and takes more than one value: a price per output (a video,
 *    an audio) is then not known to be the same at every length. */
export type FalWorst =
  | {
      seconds: { seconds: number; from: string; parts?: FalParts } | { why: string };
      outputs: { n: number; from: string } | { why: string };
      megapixels: { megapixels: number; from: string } | { why: string };
      rated?: string;
      lengthSetting?: string;
    }
  | { why: string };
/** A list of parts that each name their length (Kling v3's multi_prompt: shots, each with its own duration): `field`,
 *  the list; `length`, each part's length field; `most`, the longest a part may be; `values`, its enum where it has one. */
export type FalParts = { field: string; length: string; most: number; values?: readonly (string | number)[] };

/** Fields that bound how many outputs a job makes beside COUNTS: Seedream's max_images, up to which each of its
 *  num_images generations may return (fal's OpenAPI, read 2026-12-10). */
const MOST_COUNTS = /^max_(images|outputs|videos|audios|samples|results)$|^number_of_/;
/** A num_* field that counts frames or steps, not outputs. */
const NOT_OUTPUTS = /frame|step/;
/** A field that counts a job's outputs. */
const counts = (name: string): boolean => (COUNTS.test(name) || MOST_COUNTS.test(name)) && !NOT_OUTPUTS.test(name);
/** A field that sets the output's length, read as a length beside duration. */
const LENGTHS = (name: string): boolean => name === LENGTH_FIELD || OTHER_LENGTH.test(name) || /frames$/.test(name);
/** fal's megapixel, as fal-price.ts counts one: 1024 x 1024 pixels, rounded up. */
const MEGAPIXEL = 1024 * 1024;
/** fal's image_size presets, in pixels (as fal-price.ts SIZES). */
const PRESETS: Readonly<Record<string, readonly [number, number]>> = { square_hd: [1024, 1024], square: [512, 512], portrait_4_3: [768, 1024], portrait_16_9: [576, 1024], landscape_4_3: [1024, 768], landscape_16_9: [1024, 576] };

/** The most a field can be: its enum's largest value (numbers, or strings of a number: "15", "8s"), else its maximum (or
 *  exclusiveMaximum); undefined where it states neither, or is a union of more than one type. */
function mostOf(schema: Json, schemas: Json): number | undefined {
  const field = oneType(schema, schemas);
  if (!field) return undefined;
  if (Array.isArray(field.enum)) {
    const each = field.enum.map((value) => (typeof value === "number" ? value : typeof value === "string" && SECONDS.test(value.trim()) ? Number.parseFloat(value) : Number.NaN));
    return each.length && each.every((value) => Number.isFinite(value) && value > 0) ? Math.max(...each) : undefined;
  }
  const most = [field.maximum, field.exclusiveMaximum].find((value) => typeof value === "number" && Number.isFinite(value));
  return most as number | undefined;
}

/** The parts list `schema` is, where it is a list (or a list or null) of objects with a length field that states its most. */
function partsOf(name: string, schema: Json, schemas: Json): FalParts | { why: string } | undefined {
  if (!partsWithLength(schema, schemas)) return undefined;
  const list = [schema, ...(Array.isArray(schema.anyOf) ? schema.anyOf : []), ...(Array.isArray(schema.oneOf) ? schema.oneOf : [])].map((branch) => resolved(branch, schemas)).find((branch) => branch?.type === "array");
  const items = resolved(list?.items, schemas);
  const lengths = isObject(items?.properties) ? Object.entries(items.properties).filter(([field]) => LENGTHS(field)) : [];
  if (lengths.length !== 1 || lengths[0]![0] !== LENGTH_FIELD || !isObject(lengths[0]![1])) return { why: `gives its input ${name}, a list of parts whose length is not one ${LENGTH_FIELD} field` };
  const field = oneType(lengths[0]![1], schemas);
  const most = isObject(lengths[0]![1]) ? mostOf(lengths[0]![1], schemas) : undefined;
  if (!field || most === undefined) return { why: `gives its input ${name}, a list of parts whose ${LENGTH_FIELD} states no most` };
  return { field: name, length: LENGTH_FIELD, most, ...(Array.isArray(field.enum) ? { values: field.enum as (string | number)[] } : {}) };
}

/** The largest image a branch of image_size (a preset's name, or a width and height) allows, in pixels; or why none. */
function largestOf(branches: (Json | undefined)[], schemas: Json): { pixels: number; from: string } | { why: string } {
  let largest: { pixels: number; from: string } | undefined;
  const take = (pixels: number, from: string) => {
    if (!largest || pixels > largest.pixels) largest = { pixels, from };
  };
  for (const branch of branches) {
    if (!branch) return { why: `gives ${SIZE_FIELD} a type that does not resolve` };
    if (branch.type === "null") continue;
    if (branch.type === "string") {
      if (!Array.isArray(branch.enum)) return { why: `lets ${SIZE_FIELD} be any string` };
      for (const value of branch.enum) {
        const size = typeof value === "string" && Object.hasOwn(PRESETS, value) ? PRESETS[value] : undefined;
        if (!size) return { why: `lets ${SIZE_FIELD} be ${shownJson(value)}, a size whose pixels fal does not state` };
        take(size[0] * size[1], `${SIZE_FIELD} ${value}`);
      }
      continue;
    }
    const sides = isObject(branch.properties) ? [branch.properties.width, branch.properties.height].map((side) => (isObject(side) ? mostOf(side, schemas) : undefined)) : [];
    if (branch.type !== "object" || sides.length !== 2 || sides.some((side) => side === undefined)) return { why: `gives ${SIZE_FIELD} a width and height with no most, or a type that is neither a preset nor a size` };
    take(sides[0]! * sides[1]!, `${SIZE_FIELD} up to ${sides[0]}x${sides[1]}`);
  }
  return largest ?? { why: `gives ${SIZE_FIELD} no size` };
}

/** The most a job of `endpoint` can make by fal's OpenAPI `document` (FalWorst), or why the document gives no reading.
 *  Pure, as falLengthRuleOf: only the submit request's input and the schemas it refers to are read. */
export function falWorstOf(document: unknown, endpoint: string): FalWorst {
  const read = submitInputOf(document, endpoint);
  if ("why" in read) return read;
  const { properties, schemas, category } = read;
  const others = properties.filter(([name]) => name !== LENGTH_FIELD);

  // The longest output in seconds.
  const seconds = ((): Extract<FalWorst, { seconds: unknown }>["seconds"] => {
    const length = properties.find(([name]) => name === LENGTH_FIELD);
    if (!length) return { why: `gives its input no ${LENGTH_FIELD} field to bound the length by` };
    const twice = others.find(([name]) => LENGTHS(name));
    if (twice) return { why: `gives its input ${twice[0]} beside ${LENGTH_FIELD}, which could set the length instead` };
    let parts: FalParts | undefined;
    for (const [name, schema] of others) {
      const listed = partsOf(name, schema, schemas);
      if (listed && "why" in listed) return listed;
      if (listed && parts) return { why: `gives its input both ${parts.field} and ${name}, lists of parts that each name a length` };
      if (listed) parts = listed;
      else if (SPLITS.test(name)) return { why: `gives its input ${name}, which can split or extend the output past its ${LENGTH_FIELD}` };
    }
    const media = category && REFERENCE_CATEGORIES.has(category) ? undefined : others.find(([name]) => MEDIA.test(name));
    if (media) return { why: `gives its input ${media[0]}, media whose length fal could bill, and its category is ${category ?? "not stated"}` };
    const most = mostOf(length[1], schemas);
    if (most === undefined) return { why: `states no most for ${LENGTH_FIELD} (no enum of seconds, no maximum)` };
    return { seconds: most, from: `${LENGTH_FIELD} up to ${most} s`, ...(parts ? { parts } : {}) };
  })();

  // The most outputs: each count field's most, multiplied.
  const outputs = ((): Extract<FalWorst, { outputs: unknown }>["outputs"] => {
    let n = 1;
    const from: string[] = [];
    for (const [name, schema] of properties) {
      if (!counts(name)) continue;
      const most = mostOf(schema, schemas);
      if (most === undefined || most < 1) return { why: `gives its input ${name}, a count of outputs with no most` };
      n *= Math.ceil(most);
      from.push(`${name} up to ${most}`);
    }
    return { n, from: from.length ? from.join(" × ") : "one output: its input has no count of outputs" };
  })();

  // The largest image, in megapixels.
  const megapixels = ((): Extract<FalWorst, { megapixels: unknown }>["megapixels"] => {
    const size = properties.find(([name]) => name === SIZE_FIELD)?.[1];
    let largest: { pixels: number; from: string } | { why: string };
    if (size) {
      const union = Array.isArray(size.anyOf) ? size.anyOf : Array.isArray(size.oneOf) ? size.oneOf : [size];
      largest = largestOf(union.map((branch) => resolved(branch, schemas)), schemas);
    } else {
      const sides = ["width", "height"].map((side) => properties.find(([name]) => name === side)?.[1]).map((side) => (side ? mostOf(side, schemas) : undefined));
      largest = sides.every((side) => side !== undefined) ? { pixels: sides[0]! * sides[1]!, from: `width and height up to ${sides[0]}x${sides[1]}` } : { why: `gives its input no ${SIZE_FIELD}, nor a width and height with a most` };
    }
    return "why" in largest ? largest : { megapixels: Math.ceil(largest.pixels / MEGAPIXEL), from: largest.from };
  })();

  const setting = others.find(([name, schema]) => RATE_SETTINGS.test(name) && choices(schema, schemas) > 1);
  // A count field's words that say each output is billed (Mirelo SFX 2.0's num_samples, "Billed per sample") are the
  // count `outputs` already multiplies by.
  const billed = others.filter(([name]) => !counts(name)).flatMap(([name, schema]) => [schema.description, schema.title].filter((text): text is string => typeof text === "string" && BILLING.test(text)).map((words) => [name, words] as const))[0];
  const rated = setting ? `gives its input ${setting[0]}, a setting fal may bill at its own rate (audio, resolution, quality, mode)` : billed ? `says its input's ${billed[0]} changes the bill (${quoted(billed[1])})` : undefined;
  const sets = properties.find(([name, schema]) => LENGTHS(name) && choices(schema, schemas) > 1);
  const lengthSetting = sets ? `gives its input ${sets[0]}, which sets the output's length and takes more than one value` : undefined;
  return { seconds, outputs, megapixels, ...(rated ? { rated } : {}), ...(lengthSetting ? { lengthSetting } : {}) };
}

/** The seconds a job's `input` names under `rule`, or why it names none fal is known to bill: left out (no default is
 *  priced), not one of the enum's values, outside the bounds, a fraction where the schema takes whole seconds. */
export function derivedSeconds(input: Json, rule: FalLengthRule): { seconds: number; from: string } | { why: string } {
  const given = input[rule.field];
  if (given === undefined) return { why: `names no length (its ${rule.field}; the model's default is not priced)` };
  if (rule.values && !rule.values.includes(given as string | number)) return { why: `names ${rule.field} ${shownJson(given)}, not one of the values fal's OpenAPI lists (${rule.values.map((value) => shownJson(value)).join(", ")})` };
  let seconds: number;
  if (rule.type === "string") {
    if (typeof given !== "string" || !SECONDS.test(given.trim())) return { why: `names ${rule.field} ${shownJson(given)}, not a string of seconds as fal's OpenAPI types it` };
    seconds = Number.parseFloat(given);
  } else {
    if (typeof given !== "number" || !Number.isFinite(given)) return { why: `names ${rule.field} ${shownJson(given)}, not a number as fal's OpenAPI types it` };
    if (rule.type === "integer" && !Number.isInteger(given)) return { why: `names ${rule.field} ${given}, and fal's OpenAPI takes whole seconds` };
    seconds = given;
  }
  if (!(seconds > 0)) return { why: `names ${rule.field} ${shownJson(given)}, not a length above 0` };
  if ((rule.minimum !== undefined && seconds < rule.minimum) || (rule.maximum !== undefined && seconds > rule.maximum)) return { why: `names ${rule.field} ${seconds}, outside the ${rule.minimum ?? "-"} to ${rule.maximum ?? "-"} seconds fal's OpenAPI takes (fal could bill another length)` };
  return { seconds, from: `${rule.field}, the length field fal's OpenAPI names` };
}

/** Reads fal's OpenAPI document for `endpoint`; it throws, in words, when that can't be read. */
export type FalSchemaReader = (endpoint: string, signal: AbortSignal) => Promise<unknown>;

/** fal's public OpenAPI for `endpoint`, read on fal's host alone: https, no redirect followed, under
 *  FAL_SCHEMA_MAX_BYTES and FAL_SCHEMA_TIMEOUT_MS, no key sent. */
export const readFalOpenApi = (fetchFn?: typeof fetch): FalSchemaReader => async (endpoint, signal) => {
  const issue = falModelIdIssue(endpoint);
  if (issue) throw new Error(`the endpoint id ${issue}`);
  const url = new URL(FAL_OPENAPI);
  url.searchParams.set("endpoint_id", endpoint);
  // The fetch named, else the global one as it is at this read (not as it was when the module loaded), as every other
  // fal read here takes it.
  const response = await (fetchFn ?? globalThis.fetch)(url, { headers: { accept: "application/json", "user-agent": FETCH_USER_AGENT }, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(FAL_SCHEMA_TIMEOUT_MS)]) });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`fal's OpenAPI answered ${response.status}`);
  }
  if (Number(response.headers.get("content-length") ?? 0) > FAL_SCHEMA_MAX_BYTES || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(response.body ? `fal's OpenAPI is larger than ${FAL_SCHEMA_MAX_BYTES} bytes` : "fal's OpenAPI answered no body");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > FAL_SCHEMA_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`fal's OpenAPI is larger than ${FAL_SCHEMA_MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as unknown;
  } catch {
    throw new Error("fal's OpenAPI is not JSON");
  }
};

/** The length rules read from fal's OpenAPI, kept per endpoint, and from the same reading each endpoint's default image
 *  size (`sizeFor`) and the most a job of it can make (`worstFor`, falWorstOf). */
export type FalLengthRules = { ruleFor(endpoint: string, signal: AbortSignal): Promise<FalDerived>; known?(endpoint: string): FalDerived | undefined; sizeFor?(endpoint: string, signal: AbortSignal): Promise<FalSizeDefault>; worstFor?(endpoint: string, signal: AbortSignal): Promise<FalWorst>; inputFor?(endpoint: string, signal: AbortSignal): Promise<FalInputFields>; schemaFor?(endpoint: string, signal: AbortSignal): Promise<FalInputSchema> };

/** Length rules over `read`, each endpoint's reading (a rule or why none) kept `ttlMs`, at most `max` endpoints (the
 *  oldest read goes first). A read that fails is not kept: its words say so, and the next job reads again. Jobs that ask
 *  for an endpoint at once share one read; one whose read failed because the job that sent it was cancelled, while its
 *  own job is live, reads again with its own signal. A job cancelled while it waits stops waiting at once and is handed
 *  no rule, whatever the read gives the others. */
export function falLengthRules({ read = readFalOpenApi(), now = Date.now, ttlMs = FAL_SCHEMA_TTL_MS, max = FAL_SCHEMA_CACHE_MAX }: { read?: FalSchemaReader; now?: () => number; ttlMs?: number; max?: number } = {}): FalLengthRules {
  /** One endpoint's readings of one OpenAPI document: its length rule, its default image size, the most a job of it
   *  can make, its input fields and its input schema, each or why none. */
  type Readings = { derived: FalDerived; size: FalSizeDefault; worst: FalWorst; input: FalInputFields; schema: FalInputSchema };
  type Read = Readings & { failed: boolean };
  const kept = new Map<string, Readings & { at: number }>();
  /** The reads under way, by endpoint, with the signal of the job that sent each. */
  const reading = new Map<string, { read: Promise<Read>; signal: AbortSignal }>();
  const known = (endpoint: string): Readings | undefined => {
    const hit = kept.get(endpoint);
    return hit && now() - hit.at < ttlMs ? hit : undefined;
  };
  /** One read and its reading, kept unless the read failed. Never throws. */
  const readOnce = async (endpoint: string, signal: AbortSignal): Promise<Read> => {
    let document: unknown;
    try {
      document = await read(endpoint, signal);
    } catch (error) {
      const why = `could not be read (${(error instanceof Error ? error.message : String(error)).slice(0, 200)})`;
      return { derived: { why }, size: { why }, worst: { why }, input: { why }, schema: { why }, failed: true };
    }
    const derived = falLengthRuleOf(document, endpoint);
    const size = falImageSizeDefaultOf(document, endpoint);
    const worst = falWorstOf(document, endpoint);
    const input = falInputFieldsOf(document, endpoint);
    const schema = falInputSchemaOf(document, endpoint);
    kept.delete(endpoint);
    kept.set(endpoint, { derived, size, worst, input, schema, at: now() });
    while (kept.size > max) kept.delete(kept.keys().next().value as string);
    return { derived, size, worst, input, schema, failed: false };
  };
  /** `read`, or a refusal as soon as `signal` (the asking job's own) ends: a job that stops waiting is handed no rule,
   *  and the read goes on for any other job waiting on it. */
  const stopped = { why: "could not be read (this job was cancelled while it was read)" };
  const cancelled: Read = { derived: stopped, size: stopped, worst: stopped, input: stopped, schema: stopped, failed: true };
  const until = (read: Promise<Read>, signal: AbortSignal): Promise<Read> => {
    if (signal.aborted) return Promise.resolve(cancelled);
    return new Promise((resolve) => {
      const stop = () => resolve(cancelled);
      signal.addEventListener("abort", stop, { once: true });
      void read.then((result) => {
        signal.removeEventListener("abort", stop);
        resolve(result);
      });
    });
  };
  /** The readings for `endpoint`: kept, shared with a read under way, or read now. */
  const readingsOf = async (endpoint: string, signal: AbortSignal): Promise<Readings> => {
    for (;;) {
      const hit = known(endpoint);
      if (hit) return hit;
      if (signal.aborted) return cancelled;
      const shared = reading.get(endpoint);
      if (!shared) break;
      const result = await until(shared.read, signal);
      // A read that failed after its own job was cancelled says nothing of the endpoint: a live job reads again.
      if (!result.failed || !shared.signal.aborted || signal.aborted) return result;
      if (reading.get(endpoint) === shared) reading.delete(endpoint);
    }
    const mine = { read: readOnce(endpoint, signal), signal };
    reading.set(endpoint, mine);
    // Kept as under way until the read itself ends, not until this job stops waiting for it.
    void mine.read.then(() => {
      if (reading.get(endpoint) === mine) reading.delete(endpoint);
    });
    return until(mine.read, signal);
  };
  return {
    // A listing can use a cached rule or refusal without starting another read.
    known: (endpoint) => known(endpoint)?.derived,
    ruleFor: async (endpoint, signal) => (await readingsOf(endpoint, signal)).derived,
    sizeFor: async (endpoint, signal) => (await readingsOf(endpoint, signal)).size,
    worstFor: async (endpoint, signal) => (await readingsOf(endpoint, signal)).worst,
    inputFor: async (endpoint, signal) => (await readingsOf(endpoint, signal)).input,
    schemaFor: async (endpoint, signal) => (await readingsOf(endpoint, signal)).schema,
  };
}

/** The rules every meter shares by default, so a reading is kept across claims and jobs. */
export const FAL_LENGTH_RULES: FalLengthRules = falLengthRules();
