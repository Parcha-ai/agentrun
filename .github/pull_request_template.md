## Provider PRs

For a new or changed computer provider ([how to contribute one](https://github.com/Parcha-ai/agentrun/blob/main/packages/computer/PROVIDERS.md#how-to-contribute-a-provider)); other PRs can delete this section.

- [ ] Conformance report attached (`pnpm --filter @parcha/agentrun-computer run conformance --provider <vendor>`, with the vendor's own key)
- [ ] 0 computers left over (the report's cleanup and the sweep's `"stillThere":[]`)
- [ ] The vendor's limits named (what it refuses or skips, and why)
- [ ] The key's env name: `COMPUTER_<VENDOR>_API_KEY`

For a new or changed harness recipe ([how to write one](https://github.com/Parcha-ai/agentrun/blob/main/HARNESS.md#a-recipe)).

- [ ] Harness: `agentrun harness-check --recipe <file> --model <provider/model>` report attached, its three facts (resume, tool_gate, billing) quoted, and its row in [HARNESS-SCORECARD.md](https://github.com/Parcha-ai/agentrun/blob/main/HARNESS-SCORECARD.md) updated

## Migration PRs

For a new file in `packages/serve/src/store/postgres/migrations/`; other PRs can delete this section. The release
before this one (its server and its runners) keeps running on the schema this file leaves, so rolling back the app
needs no database restore.

- [ ] Works with the previous release: its server and runners read and write the schema this file leaves
- [ ] No drop, rename, column type change, NOT NULL without a default, or rewrite of existing data
- [ ] No `-- runners: breaking` header
- [ ] Each new CHECK or foreign key on an existing table is named, added `NOT VALID` and registered in `VALIDATED_AT_OPEN`
- [ ] The reviewer has confirmed the author's evidence that the previous release's writes already satisfy each new constraint
