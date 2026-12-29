/** What the coffee club costs a member each month, in cents. `member.since` is the date they joined. */
export function clubPrice(member) {
  return 900;
}

/** The next renewal after `date`, one month on. Dates are "YYYY-MM-DD". */
export function nextRenewal(date) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + 1);
  return d.toISOString().slice(0, 10);
}
