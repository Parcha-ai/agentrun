/** Products whose name matches the query. */
export function search(products, query) {
  return products.filter((p) => p.name.includes(query));
}
