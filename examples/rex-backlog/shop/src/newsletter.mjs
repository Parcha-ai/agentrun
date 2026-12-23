/** Who gets the newsletter: each address once, in the order they signed up. */
export function recipients(signups) {
  return [...new Set(signups.map((s) => s.email))];
}

/** One letter for each reader. */
export function letters(signups, { subject, text }) {
  return recipients(signups).map((to) => ({ to, subject, text }));
}
