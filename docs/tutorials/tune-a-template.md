# Tune a template on your own code

This is how we got `code-review` to [catch 1.6x the real bugs Greptile did](../case-studies/code-review.md). Code
review is the example, but it works for any template. That result is version 0.4.0's, which sent out eight reviewers;
today's `code-review` is one reviewer.

## 1. Apply it

First connect GitHub and add its MCP server with [the built-in GitHub App](../connect-tools.md#2-github-through-the-built-in-github-app):
the template's tools and its trigger use them. You also need a model, or applying creates nothing: an Anthropic or
OpenRouter key runs the template's own, and the template offers other choices, one on a ChatGPT sign-in. Then, in
the console, open **Templates** and press **Configure** on
**Code review**. Fill in `owner` and `repo` and tick the GitHub tools. **Run** hands the setup to your coding agent. To
apply it yourself, press the arrow beside **Run**, choose **API playground**, and press **Apply** there.

It sets up its own PR trigger and posts comment-only reviews. Where Docker is running (or Archil is on), it reads a
checkout of the pull request with a read-only shell. Without either, it reads the change through the GitHub tools.

## 2. Tell it about your repo

- `docs/CODEREVIEW.md`: what matters, what to never flag, and rules by path, like "anything under `billing/` must...".
  The reviewer follows the base branch's.
- Learning, which the template leaves off: turn it on in the agent's **Learning** tab. What you tell it after a review
  (a message on that run) becomes one line of its `corrections.md`, given whole to every later run.

That alone gets you most of the way.

## 3. Build a test set

Grab 30 to 70 merged PRs, with what your current reviewer said and any bug later traced back to each one. Put the
newest 20 or 30 aside and don't touch them until the end.

## 4. Grade blind

Have a strong model mark every finding real, nit or wrong without knowing who wrote it. Put every real bug anyone found
into one answer key, and credit every reviewer the same way, your old one included.

Watch four numbers: bugs caught, serious bugs caught, wrong findings, cost. A review that timed out counts as zero.

## 5. Change one thing at a time

Keep a change only if serious bugs caught holds up. What moved ours: the mix of reviewers, what the parent is allowed
to drop, effort per reviewer, and the `CODEREVIEW.md`.

## 6. Lock it in

Copy the template's folder, [`packages/serve/templates/code-review/`](../../packages/serve/templates/code-review/), into
your repo (from a clone of AgentRun), keeping its name: a template's folder and the `name` in its `agent.md` have to match. Turn every PR that
taught you something into an eval case under its `evals/`, then run this. The cases are real runs, so it needs a key
for the template's model (`ANTHROPIC_API_KEY` or an OpenRouter key) and it costs money:

```sh
npx @parcha/agentrun template eval ./code-review
```

[Template packages](../../packages/serve/templates/README.md) has the format.
