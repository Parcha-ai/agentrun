/** A product's place in the shop's addresses, from its name. */
export function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "-");
}

export const bySlug = (products, wanted) => products.find((p) => slug(p.name) === wanted);

/** Products whose name matches what someone typed. */
export function search(products, query) {
  return products.filter((p) => p.name.includes(query));
}
