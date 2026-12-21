import type { FalGateRefusal } from "../fal-gateway.js";
import { falModelIdIssue } from "../fal-gateway-models.js";

// Only host-defined reasons and ledger figures cross the public run boundary. Rebuild
// the message on read, even if a stored end also carries a summary.
export const MEDIA_FAILED = "media_failed";
export type MediaFailure =
  | { kind: "jail" | "save_path" | "save_extension" | "save_exists" }
  | { kind: "budget"; hold: number; available: number }
  // The caller's own program or input, each named by its kind alone: no script text, file reference, inline data or fal
  // answer crosses into the sentence.
  | { kind: "program" | "sequential" | "inline_data" | "arguments" | "disk_path" | "model_unknown" | "model_input" | "prompt_empty" }
  | { kind: "submission"; gate?: FalGateRefusal }
  // The caller's own model id, which its sentence names so the caller sees what to change: a model the agent does not list
  // on a server that holds it to its listed models (model_not_listed), and input fields the model's schema does not take,
  // or a required one left out (input_fields). The id is the only caller text either carries, and it is served only when
  // it reads as a model id (falModelIdIssue), checked again on read.
  | { kind: "model_not_listed" | "input_fields"; model: string }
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
  | { kind: "output_unsaved" };

// A refusal of the caller's program or input: running it again as it is fails the same way.
const refused = (message: string) => ({ code: MEDIA_FAILED, retryable: false, message });
// The host refuses a media call before its answer reaches the program, so the refusal ends the run there: a try/catch
// around the call never sees it. Every call-level sentence says so, as the run declarations do (media-program.ts).
const ENDS = " The run ended at this call: a try/catch around a media call does not continue past a refused one.";
// A retryable end can follow paid calls the same program already made: they keep their charges, and a new run of the
// program makes them again. Every "run again" sentence says so rather than calling the whole run free.
const RERUN = " Media calls the program made before this one keep their charges, and running the program again makes them again.";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 9 });

/** The runner's sentence for a submit this server or its gateway refused (gateway_refused), kept as the run's words. */
export const GATEWAY_REFUSED_WORDS = "Media submission refused. No job was made for that step.";

/** The class of a media run's failure (failure-cause.ts), from its kind alone: `setup` for a runner without the script
 *  jail; `limit` for the cap's room; `platform` for this server's, its gateway's or the catalog's own failure (an output
 *  it could not save, a catalog that did not answer, is loading, states no schema or refused the run's access, an input
 *  moderation could not check, a submit it refused); and `refused` for the caller's own program or input. A moderation
 *  block is the caller's input too, but its class is `refused` with no `details.reason` served (mediaRunError), so a host
 *  that pages on its own moderation keeps doing so. */
export function mediaFailureCause(reason: MediaFailure): "setup" | "limit" | "platform" | "refused" {
  switch (reason.kind) {
    case "jail":
      return "setup";
    case "budget":
      return "limit";
    case "output_unsaved":
    case "catalog_unavailable":
    case "catalog_loading":
    case "catalog_refused":
    case "model_schema":
    case "gateway_refused":
      return "platform";
    case "submission":
      return reason.gate === "moderation_unavailable" ? "platform" : "refused";
    default:
      return "refused";
  }
}

/** A stored model id as its sentence names it: the id where it reads as one, else none. */
const modelNamed = (model: unknown): string | undefined => typeof model === "string" && falModelIdIssue(model) === undefined ? model : undefined;

/** A media run's error from its kind: its code and sentence (mediaSentence), and, for a `media_failed`, the class of the
 *  failure as `details.reason` (mediaFailureCause), so a host tells the caller's own refusal from this server's failure
 *  without reading the words. A moderation block names none (mediaFailureCause). */
export function mediaRunError(reason: MediaFailure | undefined) {
  const error = reason && mediaSentence(reason);
  if (!error || error.code !== MEDIA_FAILED) return error;
  if (reason.kind === "submission" && reason.gate === "moderation_blocked") return error;
  return { ...error, details: { reason: mediaFailureCause(reason) } };
}

function mediaSentence(reason: MediaFailure): { code: string; retryable: boolean; message: string } | undefined {
  switch (reason.kind) {
    case "budget": {
      const { hold, available } = reason;
      if (!Number.isFinite(hold) || hold < 0 || !Number.isFinite(available) || available < 0) return undefined;
      return {
        // An unsent step is a media failure. It must not signal a run-level cap stop.
        code: MEDIA_FAILED, retryable: false,
        message: `Media submission refused. This step needs a ${dollars.format(hold)} hold and has ${dollars.format(available)} available. No job was submitted for this step.`,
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
    case "inline_data":
      return refused("Use a media file reference instead of inline data. Stage the file with media.upload and pass the asset it returns. Nothing was sent." + ENDS);
    case "arguments":
      return refused("A media call had invalid arguments. Check each call against the media declarations. Nothing was sent for that call." + ENDS);
    case "disk_path":
      return refused("Workspace disk paths are unavailable to media programs. Use a ready file_id instead. Nothing was sent." + ENDS);
    case "model_unknown":
      return refused("fal's catalog has no such model, or it is retired. Search with media.search({ q }) for a current one. Nothing was sent." + ENDS);
    case "model_input":
      return refused("fal rejected this model's input (422): a required field is missing or a value is not one it accepts. Check its input schema with media.search({ id }) and run again." + ENDS);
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
