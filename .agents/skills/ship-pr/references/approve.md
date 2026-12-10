# Approval mode

Only the coordinator runs `<PRs> --approve`, after every selected pull request passes the gate in
[SKILL.md](../SKILL.md). Workers, preparation-only tasks, status questions and dry runs never read
owner credentials, submit reviews or queue.

## 1. Scope

The scope is the selected PRs plus every unmerged ancestor the queue would land with them. Every
member needs its own passing gate, an eligible approving maintainer and consent before **any** member
is approved. A separately authorized lower part of a stack can go on its own. Do not add unrelated PRs.
If a gate is missing or stale, go back to preparation; approval mode does not create proof.

## 2. Consent

- **Intent is not permission.** "Ship X with auto approval" covers that named work only. It does not
  create standing consent, identify the speaker's GitHub account, waive a gate or permit self-approval.
  Never create or change a standing consent.
- **Standing consent** is an existing owner setting described in local configuration. It covers only
  that owner's mapped App authors, and only PRs with no hard block (SKILL.md, step 6).
- **A hard block needs informed sign-off:** the maintainer's own answer, naming the PR and knowing the
  disclosed change. Read the hunks to classify them; an unclear effect counts as a hard block. No bot
  score or review clears one.
- **Nothing waives** proof, required CI, unresolved threads, the owner's approval bar (SKILL.md,
  step 5), identity or queue rules.
- A consent reference in a PR body or a local note is not proof. Verify the original message and who
  sent it.
- `--to merge` uses existing standing consent only and does not ask owners it does not cover.
  `--approve` may ask for a missing sign-off, once, with the concrete batch line.
- A changed head needs a fresh gate. Task-scoped consent still applies after a necessary restack if the
  scope is the same and no new hard block appeared; consent given for an exact SHA does not.

## 3. Identity

Do this only after scope and consent pass.

1. Take the owner for the PR's App author from local configuration (`SHIP_PR_LOCAL`, else `local.md`).
   An author with no mapping goes to the maintainer; never invent one. A person's own PR needs another
   maintainer's normal review.
2. Check that the owner is an eligible approver under the current `main` ruleset and
   `.github/CODEOWNERS`.
3. Use only the already configured owner wrapper. `GET /user` through it must return the mapped owner,
   who must also be the one who consented and must not be the PR's author.

If any of these fails, stop. Never log in, create a wrapper, copy a credential, or approve as the
authoring App or another account.

## 4. Approve, pinned to the SHA

Re-read the heads, bases and stack membership. Then, as the owner, call GitHub's review API with
`event=APPROVE` and **`commit_id=<full gated head SHA>`**. `gh pr review` has no commit binding, so do
not use it. The text states the evidence and hard blocks, and does not claim a person read code they
did not read. Reuse that owner's valid approval at the same head instead of adding another. Through the
App, confirm the review's author, state and commit.

## 5. Queue

1. Re-read the `main` ruleset: merge queue active, squash, required checks, at least one approval, stale
   approvals dismissed, threads resolved. If a rule is missing or unreadable, stop.
2. Re-read every head, CI, threads and the approvals.
3. Standalone PR: `gh pr merge <n> --auto --squash --match-head-commit <gated sha>`.
   Native stack: the `merge_action=merge_queue` API in [gh-stack](../../gh-stack/SKILL.md), on the
   stack's actual top selected PR. It takes no expected heads, so keep writers stopped and compare every
   queued head with the gated one right after.

Never merge directly, bypass the queue or use `--admin`. An unsupported queue action is a blocker.

## 6. Races and landing

- **A call timed out:** read the review, async request or queue state before any retry.
- **A head, base or dependency changed:** stop approving and queueing. Remove the affected PRs from the
  queue where permitted, and dismiss only the delegated owner's own affected review, as that owner,
  with the reason. If you cannot, tell the maintainer the exact state at once. Then gate again.
- **Landing:** follow SKILL.md step 7 for each PR. Report approved, queued and merged separately, and
  do not call the work done until every PR in scope is merged and its main check (`main-check.yml`) is checked.
