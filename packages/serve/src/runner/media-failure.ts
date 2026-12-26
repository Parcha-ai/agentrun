import type { FalGateRefusal } from "../fal-gateway.js";
import { falModelIdIssue } from "../fal-gateway-models.js";

// Only host-defined reasons and ledger figures cross the public run boundary. Rebuild
// the message on read, even if a stored end also carries a summary.
export const MEDIA_FAILED = "media_failed";
/** The most media calls one program makes, each list, search, upload, run and save counted as one. */
export const MEDIA_MAX_CALLS = 64;
/** What was wrong with a file the caller gave: not in an accepted form (`form`; `upload_form` for media.upload, which
 *  takes no asset), not an asset of this run's as a call returned it (`asset`), not there or not open to this run
 *  (`unreadable`), larger than an input may be (`too_large`), no media file (`type`), another file than the run first read
 *  (`changed`), one file too many for a call (`too_many`), or given where the model's schema takes none (`undeclared`). */
export type InputFileFault = "form" | "upload_form" | "asset" | "unreadable" | "too_large" | "type" | "changed" | "too_many" | "undeclared";
/** The most input files one media call takes, and the most MiB each may be. */
export const INPUT_FILES_MAX = 20;
export const INPUT_FILE_MIB = 50;
export type MediaFailure =
  | { kind: "jail" | "save_path" | "save_extension" | "save_exists" }
  // The cap's room for a step: the run's own budget spent (`by` absent), or the step's provider allowance and the run's
  // pool spent while another provider's allowance still holds budget (`by: "allowance"`), how the run's budget was split.
  | { kind: "budget"; hold: number; available: number; by?: "allowance" }
  // The caller's own program or input, each named by its kind alone: no script text, file reference, inline data or fal
  // answer crosses into the sentence.
  | { kind: "program" | "sequential" | "inline_data" | "arguments" | "disk_path" | "model_unknown" | "model_input" | "content_policy" | "prompt_empty" }
  // A file the caller gave a call that can't be used (`why`), and the field it was given in (`field`), named only where the
  // model's own schema declares it: never the reference, the address or a field name the program made up.
  | { kind: "input_file"; why: InputFileFault; field?: string }
  // The program asked for one more media call than a program may make (`limit`), with `finished` calls answered before it.
  | { kind: "call_limit"; limit: number; finished: number }
  // The program used its whole script time (`seconds`), waits for a model apart, with `finished` calls answered before it.
  | { kind: "time_limit"; seconds: number; finished: number }
  | { kind: "submission"; gate?: FalGateRefusal }
  // The caller's own model id, which its sentence names so the caller sees what to change: a model the agent does not list
  // on a server that holds it to its listed models (model_not_listed), and input fields the model's schema does not take,
  // or a required one left out (input_fields). The id is the only caller text either carries, and it is served only when
  // it reads as a model id (falModelIdIssue), checked again on read.
  | { kind: "model_not_listed" | "input_fields"; model?: string }
  // This server's or its model gateway's own refusal of a submit (its prices, its key, its route, the gateway's checks):
  // never the caller's program, so its class is `platform`. Its error stays the run_failed it was, in the host's words.
  | { kind: "gateway_refused" }
  // The gateway's answer about a named model the catalog had no row for: fal does not serve it (not listed, or retired).
  | { kind: "model_unserved" }
  // A named model with no catalog row and no input schema fal states, whose input names a file field: which of its fields
  // take files can't be told, so nothing is staged or sent. Its schema may read again in a moment.
  | { kind: "model_schema" }
  // The catalog did not answer a media call's read of it at all (an error or an unreadable page): nothing is held or sent,
  // and the same call may go through once it answers.
  | { kind: "catalog_unavailable" }
  // media.search({ id }) while the catalog is still loading and has no row for the model yet: no answer about the model.
  // Nothing is sent, and the same call may find it once the catalog has loaded.
  | { kind: "catalog_loading" }
  // The catalog refused a media call's read of it (no key or gateway route for the run, a 401/403 or other refusal, an
  // answer larger than the call takes): nothing is held or sent, and the same call fails the same way again.
  | { kind: "catalog_refused" }
  // The catalog rejected the query a media call made of it (a 400/422: a paging cursor it no longer takes, a search
  // field or model id it does not accept): the program's arguments, not the run's access. Nothing is held or sent, and
  // the same call fails the same way again.
  | { kind: "catalog_query" }
  // fal answered a job's result, and an output in it could not be saved to the run's files: refused (a type the bytes are
  // not, a type no file of the run's holds) at once, or failing (its download, its write) on each of the job's collections.
  // `overMib`: it was refused as larger than the most a file may be, that many MiB. `unread`: it is in the run's files, and
  // reading it back failed on each collection.
  | { kind: "output_unsaved"; overMib?: number; unread?: true };

// A refusal of the caller's program or input: running it again as it is fails the same way.
const refused = (message: string) => ({ code: MEDIA_FAILED, retryable: false, message });
// What a program that reached a limit of its own (call_limit, time_limit) keeps, and how to go on from there.
const KEPT = " Files already saved are kept, and finished calls may still be charged.";
const REST = " Make the rest in a new program, without repeating the finished calls.";
// The host refuses a media call before its answer reaches the program, so the refusal ends the run there: a try/catch
// around the call never sees it. Every call-level sentence says so, as the run declarations do (media-program.ts).
const ENDS = " The run ended at this call: a try/catch around a media call does not continue past a refused one.";
// A retryable end can follow paid calls the same program already made: they may still be charged, and a new run of the
// program makes them again. Every "run again" sentence says so rather than calling the whole run free.
const RERUN = " Media calls the program made before this one may still be charged, and running the program again makes them again.";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 9 });

/** The runner's sentence for a submit this server or its gateway refused (gateway_refused), kept as the run's words. */
export const GATEWAY_REFUSED_WORDS = "Media submission refused. No job was made for that step.";

/** The kinds that are the caller's own program or input, each by name: an error in its own code, a second media call
 *  before the first finished, more media calls or script time than a program may take (call_limit, time_limit), inline data, a file it gave that can't be used (input_file), invalid arguments, a disk path, a malformed or retired model id or one its
 *  catalog row says fal does not have (model_unknown), fal's refusal of its input (model_input), its provider's content
 *  policy's refusal of it (content_policy), an empty prompt, a catalog query it made wrong, a model the agent does not list, input fields its schema does not take, and an output
 *  path or name it gave that is reserved, does not match or is taken. A kind not named here is never the caller's. */
const CALLER_KINDS: ReadonlySet<MediaFailure["kind"]> = new Set<MediaFailure["kind"]>([
  "program", "sequential", "call_limit", "time_limit", "inline_data", "input_file", "arguments", "disk_path", "model_unknown", "model_input", "content_policy", "prompt_empty",
  "catalog_query", "model_not_listed", "input_fields", "save_path", "save_extension", "save_exists",
]);

/** The class of a media run's failure (failure-cause.ts), from its kind alone: `setup` for a runner without the script
 *  jail; `limit` for the cap's room; `refused` for the caller's own program or input (CALLER_KINDS, and a submission its
 *  input was refused for, a moderation block included); and `platform` for every other kind: this server's, its
 *  gateway's or the catalog's own failure (an output it could not save, a catalog that did not answer, is loading,
 *  states no schema or refused the run's access, an input moderation could not check, a submit it refused), the gateway's
 *  answer that fal does not serve a model our catalog had no row for (model_unserved: our catalog or the gateway's may
 *  be the stale one), and any kind added later until it is named here. So a new kind fails closed: it pages until it is
 *  named the caller's. A moderation block is `refused` but serves no `details.reason` (mediaRunError), so a host that
 *  pages on its own moderation keeps doing so. */
export function mediaFailureCause(reason: MediaFailure): "setup" | "limit" | "platform" | "refused" {
  switch (reason.kind) {
    case "jail":
      return "setup";
    case "budget":
      // The run's own budget spent is the caller's limit; one held in another provider's allowance is how it was split.
      return reason.by === "allowance" ? "platform" : "limit";
    case "submission":
      return reason.gate === "moderation_unavailable" ? "platform" : "refused";
    case "output_unsaved":
      // An output larger than a file may be is what the program asked the model for; any other is this server's.
      return reason.overMib === undefined ? "platform" : "refused";
    default:
      return CALLER_KINDS.has(reason.kind) ? "refused" : "platform";
  }
}

/** A stored model id as its sentence names it: the id where it reads as one, else none. */
const modelNamed = (model: unknown): string | undefined => typeof model === "string" && falModelIdIssue(model) === undefined ? model : undefined;

// The forms every call takes. media.upload makes an asset and takes none, so the asset is named for the other calls alone.
const FILE_FORMS = " Give a file as { file_id }, { attachment_id }, { context_path } or { run_id, path }, or as a public https:// address with no sign-in and no redirect.";
const INPUT_FILE_SAID: Record<InputFileFault, (file: string) => string> = {
  form: (file) => `${file} is empty or not in a form a media call takes.${FILE_FORMS} An asset a media call returned is taken too, whole.`,
  upload_form: () => `The file given to media.upload is empty or not in a form it takes.${FILE_FORMS}`,
  asset: (file) => `${file} is not an asset of this run, or was modified. Pass the whole asset as the media call returned it.`,
  unreadable: (file) => `${file} could not be read: it does not exist, this run may not open it, or its address is not public or redirects.${FILE_FORMS}`,
  too_large: (file) => `${file} is larger than ${INPUT_FILE_MIB} MiB, the most an input file may be. Give a smaller file.`,
  type: (file) => `${file} is not an image, audio, video or 3D file a media call takes, or its content does not match its stated type. Give another file.`,
  changed: (file) => `${file} has changed since the run first read it. Run the program again with the file as it is now.${RERUN}`,
  too_many: () => `The call gives more than ${INPUT_FILES_MAX} input files, the most one media call takes. Give fewer files.`,
  undeclared: (file) => `${file} holds a file, a link or raw data where the model's input schema takes none. Check its file fields with media.search({ id }).`,
};
/** The sentence for a file the caller gave that can't be used; none for a stored end that names no known fault. The field
 *  is named where it reads as a schema's field name, checked again on read. */
function inputFileSaid(why: unknown, field: unknown): string | undefined {
  if (typeof why !== "string" || !Object.hasOwn(INPUT_FILE_SAID, why)) return undefined;
  const file = typeof field === "string" && /^[a-z][a-z0-9_]{0,63}$/i.test(field) ? `The input ${field}` : "An input of this call";
  return INPUT_FILE_SAID[why as InputFileFault](file) + " No job was made and nothing was charged for this call.";
}

/** A media run's error from its kind: its code and sentence (mediaSentence), and, for a `media_failed` or a media
 *  output's `output_invalid` (a path or name the program gave), the class of the failure as `details.reason`
 *  (mediaFailureCause), so a host tells the caller's own refusal from this server's failure without reading the words. A
 *  moderation block names none (mediaFailureCause); a runner without the script jail (`runner_refused`) keeps its own. */
export function mediaRunError(reason: MediaFailure | undefined) {
  const error = reason && mediaSentence(reason);
  if (!error || (error.code !== MEDIA_FAILED && error.code !== "output_invalid")) return error;
  if (reason.kind === "submission" && reason.gate === "moderation_blocked") return error;
  return { ...error, details: { reason: mediaFailureCause(reason) } };
}

function mediaSentence(reason: MediaFailure): { code: string; retryable: boolean; message: string } | undefined {
  switch (reason.kind) {
    case "budget": {
      const { hold, available } = reason;
      if (!Number.isFinite(hold) || hold < 0 || !Number.isFinite(available) || available < 0) return undefined;
      const needs = `Media submission refused. This step needs a ${dollars.format(hold)} hold and has ${dollars.format(available)} available.`;
      return {
        // An unsent step is a media failure. It must not signal a run-level cap stop.
        code: MEDIA_FAILED, retryable: false,
        message: reason.by === "allowance"
          ? `${needs} Its provider's allowance and the run's remaining budget are spent, while another provider's allowance on this run still holds budget. No job was submitted for this step.`
          : `${needs} No job was submitted for this step. Raise the run's cost cap (max_cost_usd) to make room for it, and run it again.${RERUN}`,
      };
    }
    case "jail":
      return { code: "runner_refused", retryable: false, message: "Media programs require the script jail. Ask the operator to enable it on every runner." };
    case "save_path":
      return { code: "output_invalid", retryable: false, message: "Choose a new output path under media/. Use a bare filename or a path such as media/clips/output.mp4. The inputs/ and fal- prefixes inside media/ are reserved." };
    case "save_extension":
      return { code: "output_invalid", retryable: false, message: "Choose a matching media extension for the file being saved." };
    case "save_exists":
      return { code: "output_invalid", retryable: false, message: "Media path is already in use. Save to a new filename." };
    case "program":
      return refused("The media program stopped on an error in its own code: a syntax error or an uncaught exception. Fix the script and run it again.");
    case "sequential":
      return refused("The media program made a second media call before the first one finished. Await each media call sequentially, without Promise.all or gather.");
    case "call_limit": {
      const { limit, finished } = reason;
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(finished) || finished < 0) return undefined;
      return refused(`The media program reached its limit of ${limit} media calls: ${finished} finished, and the next one was not made. Each media.list, search, upload, run and save counts as one call.` + KEPT + REST + ENDS);
    }
    case "time_limit": {
      const { seconds, finished } = reason;
      if (!Number.isSafeInteger(seconds) || seconds < 1 || !Number.isSafeInteger(finished) || finished < 0) return undefined;
      return refused(`The media program used all of its ${seconds} seconds of script time: ${finished} media calls finished. The script runs again from its start at each call, so its own work counts each time. Waiting for a model does not count.` + KEPT + REST);
    }
    case "inline_data":
      return refused("Use a media file reference instead of inline data. Stage the file with media.upload and pass the asset it returns. Nothing was sent." + ENDS);
    case "input_file": {
      const said = inputFileSaid(reason.why, reason.field);
      return said ? refused(said + ENDS) : undefined;
    }
    case "arguments":
      return refused("A media call had invalid arguments. Check each call against the media declarations. Nothing was sent for that call." + ENDS);
    case "disk_path":
      return refused("Workspace disk paths are unavailable to media programs. Use a ready file_id instead. Nothing was sent." + ENDS);
    case "model_unknown":
      return refused("fal's catalog has no such model, or it is retired. Search with media.search({ q }) for a current one. Nothing was sent." + ENDS);
    case "model_input":
      return refused("fal rejected this model's input (422): a required field is missing or a value is not one it accepts. Check its input schema with media.search({ id }) and run again." + ENDS);
    case "content_policy":
      return refused("The model provider's content policy refused this input (422). Do not retry it unchanged: it would be refused again. Change the input, or tell the user what was refused." + ENDS);
    case "submission":
      if (reason.gate === "moderation_blocked") return refused("Grep's content policy refused this input. Do not reword or retry it. Tell the user what was refused. Nothing was sent or charged for this call." + ENDS);
      if (reason.gate === "input_media_unreadable") return refused("Use an https link to a supported image or video. Nothing was sent or charged for this call." + ENDS);
      if (reason.gate === "moderation_unavailable") return { code: MEDIA_FAILED, retryable: true, message: "This input could not be checked right now. Nothing was sent or charged. Try again in a minute." + RERUN + ENDS };
      return refused("Media submission refused. No job was made for that step." + ENDS);
    case "prompt_empty":
      return refused("This model needs a prompt, and the prompt is empty. Nothing was sent: give it a prompt that says what to make, and run again." + ENDS);
    case "model_not_listed": {
      const model = modelNamed(reason.model);
      return refused(`${model ? `The fal model ${model} is` : "This fal model is"} not one of this agent's fal models, and the agent is held to the models it lists. Add it to the agent's fal models, or use one the agent lists. Nothing was sent or charged for this call.` + ENDS);
    }
    case "input_fields": {
      const model = modelNamed(reason.model);
      return refused(`${model ? `The fal model ${model}` : "This fal model"} does not take this input: a field its input schema does not name, or a required field left out. Nothing was sent or charged for this call: check its fields with media.search({ id${model ? `: "${model}"` : ""} }) and run again.` + ENDS);
    }
    case "gateway_refused":
      return undefined;
    case "model_unserved":
      return refused("fal does not serve this model: it is not listed, or it is retired. Check the id, or search with media.search({ q }) for a current one. No job was made and nothing was charged for this call." + ENDS);
    case "catalog_unavailable":
      return { code: MEDIA_FAILED, retryable: true, message: "The model catalog did not answer, so nothing was sent or charged for this call. Run again in a minute." + RERUN + ENDS };
    case "catalog_loading":
      return { code: MEDIA_FAILED, retryable: true, message: "The model catalog is still loading and has no entry for this model yet, so nothing was sent or charged for this call. Run again in a minute." + RERUN + ENDS };
    case "catalog_refused":
      return refused("The model catalog refused this call: the run has no media access, or the catalog's answer could not be taken. Nothing was sent or charged for this call. Ask the operator to check the run's media access." + ENDS);
    case "catalog_query":
      return refused("The model catalog rejected this call's query: a paging cursor it no longer takes, or a search field or model id it does not accept. Nothing was sent or charged for this call. Start paging again from the first page without a cursor, or check the search fields and the model id." + ENDS);
    case "model_schema":
      return { code: MEDIA_FAILED, retryable: true, message: "fal states no input schema for this model right now, so its file fields could not be staged and nothing was sent for this call. Run again in a minute, or check the id with media.search({ id })." + RERUN + ENDS };
    case "output_unsaved":
      if (Number.isSafeInteger(reason.overMib)) return refused(`fal finished this media job, but an output in its result is larger than ${reason.overMib} MiB, the most a file may be, so it was not saved. The job may still be charged. Ask the model for a shorter or smaller output: running the program again unchanged makes the same job again.` + ENDS);
      if (reason.unread) return refused("fal finished this media job, and its output is in the run's files, but could not be read back. The job may still be charged. Take the file from the run's files: running the program again makes the job again." + ENDS);
      return refused("fal finished this media job, but an output in its result could not be saved to the run's files. Running the program again makes the job again." + ENDS);
    default:
      return undefined;
  }
}

export class MediaProblem extends Error {
  /** `detail`: the host's own bounded words on what failed (unsavedReasons), for its log and journal alone: never in the
   *  run's error, which says the reason's kind (mediaRunError). `refusedAs`: which refusal of a submit it was, for the
   *  runner's log alone (media-loop.ts mediaFailureLine): the input refusal's fixed name and the model id
   *  (`input=input_fields model=demo/edit`), or this server's or the gateway's own words for its refusal, never the
   *  caller's input. */
  constructor(readonly reason: MediaFailure, readonly detail?: readonly string[], readonly refusedAs?: string) {
    super(mediaRunError(reason)?.message ?? (reason.kind === "gateway_refused" ? GATEWAY_REFUSED_WORDS : "Media program failed."));
  }
}
