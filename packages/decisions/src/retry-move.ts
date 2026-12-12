type AttemptEvidence =
  | { kind: "never-sent" }
  | { kind: "refused-with-delay"; delayMs: number }
  | { kind: "refused-without-delay" }
  | { kind: "possibly-charged" }
  | { kind: "completed" };

type AttemptLimits = {
  attempt: number;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
};

type RetryMove = { kind: "retry"; delayMs: number } | { kind: "give-up" } | { kind: "finish" };

/** Decide whether another attempt is allowed. The caller reads the budget where its response handling needs it. */
export function retryMove(evidence: AttemptEvidence, limits: AttemptLimits, remainingMs?: () => number): RetryMove {
  const { attempt, maxAttempts, retryBaseMs, retryMaxMs } = limits;
  switch (evidence.kind) {
    case "never-sent": {
      if (attempt >= maxAttempts) return { kind: "give-up" };
      const delayMs = Math.min(retryMaxMs, retryBaseMs * 2 ** (attempt - 1));
      return { kind: "retry", delayMs };
    }
    case "refused-with-delay":
      if (attempt < maxAttempts && remainingMs && evidence.delayMs < remainingMs()) {
        return { kind: "retry", delayMs: evidence.delayMs };
      }
      return { kind: "give-up" };
    case "refused-without-delay":
      return { kind: "give-up" };
    case "possibly-charged":
    case "completed":
      return { kind: "finish" };
  }
}
