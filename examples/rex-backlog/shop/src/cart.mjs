/** The cart's total in cents. Each line: { price, qty, discount? } with discount as a percentage. */
export function total(lines) {
  return lines.reduce((sum, line) => sum + line.price - (line.discount ?? 0), 0);
}
