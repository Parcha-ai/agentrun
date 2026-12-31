// Apart from loop-contract.ts, which hands it on: the runner's redactor throws it, and the check of a big file loads that
// redactor in a process of its own (workspace/checks-apart.ts), without the loop.
/** A claim its spec builder refuses before anything of the run runs (a handed sign-in that won't read back, an MCP pin
 *  that can't be made): the loop ends the run failed in these words, with nothing sent. Its message names no secret. */
export class ClaimRefused extends Error {
  override name = "ClaimRefused";
  /** The failure's class (failure-cause.ts): `harness_signin` for a sign-in the run's harness needs that is not there or
   *  will not read back, else `refused`. */
  readonly failure: "refused" | "harness_signin";
  constructor(message?: string, options: ErrorOptions & { readonly failure?: "refused" | "harness_signin" } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.failure = options.failure ?? "refused";
  }
}
