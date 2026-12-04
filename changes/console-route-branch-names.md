---
packages: @parcha/agentrun-serve
kind: feature
---
The console's workflow node form edits a route's branch names. Each branch of a route, of either form, has a name field under the field that decides among them: a judged route's question, where the branch's criteria stay under its name, or a route by value's `valuePath`, whose text takes the branch named as it, matched exactly. A rename goes through the workflow edits' `renameBranch`, so `otherwise` and `unsure` follow it, and a name another branch has, an empty one or one the edits refuse is said under the field and nothing is written. A route by value's `otherwise` is picked among its branches; Not set removes it. A rename does not follow a later node that compares the recorded choice (`<as>.taken` in code, or another route by value reading it).
