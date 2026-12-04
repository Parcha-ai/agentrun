# Workflow views

The workflow graph, a run's live graph with its node drawer, the workflow editor and a node's property form
(`components/NodeForm.tsx`), as one set of React views that any AgentRun console can render. They live in the
console's sources until they are published as a package of their own; the console imports them as `@/workflow-ui/...`,
and its type-check, tests and build cover them.

Two rules keep them ready to leave:

- They import nothing from outside this folder but the DSL's sources (`@dsl/...`), the DSL's workflow JSON Schema
  (`lib/workflowSchema.ts`, the one module that reads it) and a few npm packages the console depends on. Their
  buttons, chips, dialog, fields, picker and switch are their own, in the design system's token classes only (`ui/`).
- They ask nothing of a server themselves. Every request goes through a function the host passes them (`client.ts`):
  the editor's check, a run graph's read, pause and resume, and a run file's bytes. An image of a run's file is the Blob
  the host's read gives, drawn from an object URL the views revoke when it goes, never the server's URL in an
  `<img src>`: each console authenticates its own way (a cookie, a bearer and a workspace, another API). What the
  server offers comes in as data: the node form's `options.capabilities` is the host's GET /v2/capabilities answer,
  as it is.

`src/workflowUi.test.tsx` holds both.

One dependency is not code yet: their styles. The views use the console's stylesheet and Tailwind config: the graph's
`svg.wf` and `.wf ...` rules in `src/styles.css`, the `--wf-*` colour tokens in `src/tokens.css`, the `caps` utility,
the `wf-*` colour utilities (`border-wf-parallel`, `bg-wf-tool`, `text-wf-tool`), and the design system's token scales
and colours (`rounded-action`, `h-control-*`, `text-micro`, `bg-card`, `text-muted-foreground`). A console that renders them
today has to bring those along; when the views are published, their stylesheet goes with them.
