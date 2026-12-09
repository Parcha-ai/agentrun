/** Every cap-shaped error prefix. Readers which display or classify errors use
 * this; spend must use the narrower released-store decoder below. */
export const LEGACY_CAP_REFUSAL_PREFIX = /^spend_cap_reached(?: \([^)]*\))?: /;

/** Compatibility decoder for the exact opening written by releases before
 * request markers carried `capRefused`. It is deliberately not the broad cap
 * prefix: provider errors can begin with those words after a request was sent. */
export const legacyCapRefusal = (errorMessage: unknown): boolean =>
  typeof errorMessage === "string" && errorMessage.startsWith("spend_cap_reached: the next model request was not sent.");
