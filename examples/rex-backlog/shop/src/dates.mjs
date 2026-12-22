/** The next invoice date, one month on. Dates are "YYYY-MM-DD". */
export function nextInvoice(date) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + 1);
  return d.toISOString().slice(0, 10);
}
