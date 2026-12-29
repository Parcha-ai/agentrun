/** What a cart costs, in cents. Each line is { product, qty, discount? }, with the discount as a percentage. */
export function cartTotal(lines) {
  return lines.reduce((sum, line) => sum + line.product.price - (line.discount ?? 0), 0);
}
