// The workflow document's JSON Schema, as the DSL package publishes it (`@parcha/agentrun-dsl/schema`, generated from its
// types): the type of each field of each node kind, and what each field is for. The one module that reads the file, so a
// host that gets the schema another way changes this line alone.
import schema from "@dsl/../schema/workflow.schema.json";
import type { WorkflowJsonSchema } from "./nodeFields";

export const WORKFLOW_SCHEMA = schema as unknown as WorkflowJsonSchema;
