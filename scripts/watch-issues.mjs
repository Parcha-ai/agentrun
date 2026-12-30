// Only the Actions bot's issues are candidates, even if a person used the same title.
// If the list is cut at 100, the next run can pick up older duplicates after this run closes the ones it sees.
export const LIST_ISSUES = ['issue', 'list', '--state', 'open', '--author', 'github-actions[bot]', '--limit', '100', '--json', 'number,title'];

/** Keep the highest-numbered issue for this watch while red. On green close every match. */
export function watchIssuePlan({ open, prefix, suffix, failure, greenComment }) {
  const ours = open.filter(({ title }) => title.startsWith(prefix) && title.endsWith(suffix))
    .sort((a, b) => b.number - a.number);
  const close = (issue, comment) => ['issue', 'close', String(issue.number), '--comment', comment];
  if (!failure) return ours.map((issue) => close(issue, greenComment));

  const { title, body, comment } = failure;
  const [newest, ...older] = ours;
  if (!newest) return [['issue', 'create', '--title', title, '--body', body]];
  return [
    ['issue', 'edit', String(newest.number), '--title', title, '--body', body],
    ['issue', 'comment', String(newest.number), '--body', comment],
    ...older.map((issue) => close(issue, `Tracking continues in #${newest.number}.`)),
  ];
}
