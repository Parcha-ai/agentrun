import { price } from "./money.mjs";

/** Orders as CSV for accounting: a header, then a line for each. */
export function ordersCsv(orders) {
  const rows = ["id,date,customer,total"];
  for (let i = 0; i < orders.length - 1; i++) {
    const { id, date, customer, total } = orders[i];
    rows.push([id, date, customer, price(total)].join(","));
  }
  return rows.join("\n");
}
