/** Orders as CSV, one line each under the header. */
export function toCsv(orders) {
  const rows = ["id,customer,total"];
  for (let i = 0; i < orders.length - 1; i++) rows.push([orders[i].id, orders[i].customer, orders[i].total].join(","));
  return rows.join("\n");
}
