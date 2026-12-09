# Shared agent creation skills

`packages/serve/skills/agentrun-create/` is the source for guided agent creation in coding agents and hosted Build. It contains one shared workflow, five use-case modules and adapters for the actual host. The modules guide Coding, Media, GTM, Productivity and More (everything else); each supports a custom goal and reuses answers already supplied.

The creation workflow loads when setup reaches agent creation. `agentrun skill read --name agentrun-create` verifies the packaged content and keeps an immutable copy under the AgentRun data directory. The returned `bundle_sha256` identifies that copy; use `--revision` with the same hash for the selected use-case module and when resuming. Retained revisions preserve their original module names and bytes; a current release resolves older category names to its corresponding modules without replacing a saved pin. The CLI's own skill and the setup skill load this workflow rather than maintaining another questionnaire. Reading skills is offline and needs no API credential.

The server distributes the same files beneath `/skills/agentrun-create/`. `manifest.json` records the version, each content file's SHA-256, and the SHA-256 of the compact JSON object mapping sorted relative paths to their hashes. A consumer verifies all files before using the release. A new release may change instructions for new tasks; existing tasks retain their saved revision. A missing or corrupt saved revision is an error, never a reason to substitute the latest content silently.

After editing the canonical files, set `metadata.version` in the common `SKILL.md` and regenerate the manifest:

```sh
node scripts/generate-creation-skills.mjs
node scripts/generate-creation-skills.mjs --check
```

Commit the content and manifest together. The check reads the canonical files without modifying them and fails on stale hashes or version metadata; the repository's generated-file CI gate runs it too. `skill read` reports this common bundle version for every module, with the module's own file SHA and the same `bundle_sha256`.

Local and self-hosted servers advertise `backend: "local"`, including servers reached at public HTTPS addresses. Their creation adapter uses the native template dry-run/apply and agent-create APIs. It reviews the exact configuration and permissions, creates only after confirmation, and keeps first runs and trigger activation explicit. It never calls hosted plan or claim routes.

Hosted claims require a positive hosted capability and successful authenticated onboarding discovery on the selected server. Live relevant partner offers appear alongside supported examples and custom configurations, with general AgentRun credit status presented separately. Confirming the exact hosted plan unlocks eligible claim links before creation; the person still uses the normal browser verification and claim controls. A remote URL, managed model gateway or category selection does not establish eligibility. Contradictory or unavailable capability responses leave the mode unresolved.

Hosted consumers may vendor a release from an immutable public Git commit, preserving its manifest, license and hashes. Vendoring is a build-time operation: runtime loading stays offline. A hosted consumer retains earlier published bundles and per-conversation snapshots, and validates the vendored content against its source pin. Changes to the shared questions and adapters are authored here.
