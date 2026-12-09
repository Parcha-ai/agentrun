/** A cap refusal written before request markers carried `capRefused`. Current
 * rows must use their marker instead of deriving state from these words. */
export const LEGACY_CAP_REFUSAL_PREFIX = /^spend_cap_reached(?: \([^)]*\))?: /;

/** Compatibility decoder for an unmarked assistant error from an older run. */
export const legacyCapRefusal = (errorMessage: unknown): boolean =>
  typeof errorMessage === "string" && LEGACY_CAP_REFUSAL_PREFIX.test(errorMessage);
