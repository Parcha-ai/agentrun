/** Who gets the newsletter: each address once, tidy, in the order they signed up. */
export function recipients(signups) {
  return [...new Set(signups.map((s) => s.email))];
}
