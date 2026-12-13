// Only host-defined reasons and ledger figures cross the public run boundary. Rebuild
// the message on read, even if a stored end also carries a summary.
export const MEDIA_FAILED = "media_failed";
export type MediaFailure =
  | { kind: "jail" | "save_path" | "save_extension" | "save_exists" }
  | { kind: "budget"; hold: number; available: number };

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 9 });

export function mediaRunError(reason: MediaFailure | undefined) {
  switch (reason?.kind) {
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
    default:
      return undefined;
  }
}

export class MediaProblem extends Error {
  constructor(readonly reason: MediaFailure) {
    super(mediaRunError(reason)?.message ?? "Media program failed.");
  }
}
