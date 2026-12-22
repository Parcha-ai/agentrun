/** A product's web address from its name. */
export function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "-");
}
