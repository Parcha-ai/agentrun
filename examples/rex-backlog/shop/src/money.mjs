/** A price as the shop shows it, from cents. */
export function price(cents) {
  return `$${cents / 100}`;
}
