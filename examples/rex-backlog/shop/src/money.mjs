/** A price as the shop writes it, from cents. */
export function price(cents) {
  return `$${cents / 100}`;
}
