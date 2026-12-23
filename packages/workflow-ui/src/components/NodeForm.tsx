import { format, kindLabel, LabelContext, useLabels, type WorkflowLabels } from "../labels";
import { EditError, type EditResult, type RenameResult, renameBranch, setBranchCriteria, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
import { GENERATIVE_NODE_KINDS } from "@dsl/vocabulary";
import * as React from "react";
import { cn } from "../lib/cn";
import { type AnswerRule, answerRule, asksOutQuestions, callSchema, EMPTY_SCHEMA, type FieldChoices, fieldChoices, giveOutSchema, judgedBranches, type NodeFormCapabilities, routeBranches, schemaScope, schemasOf } from "../lib/nodeChoices";
import { addQuestion } from "../lib/questions";
import { ConditionField } from "./ConditionField";
import { ArgsField, argsFit, argsSchemaOf } from "./ArgsField";
import { type Completion, fillsPlaceholders, placeholderCompletions, stepName, unsetReads } from "../lib/stateNames";
import { draftOf, editField, type FieldInput, fits, issuePlace, nodeAt, type NodeField, nodeFields, readDraft, writesUnderLabel } from "../lib/nodeFields";
import { Button } from "../ui/button";
import { Chip } from "../ui/chip";
import { Checkbox, Field, Input, Textarea } from "../ui/field";
import { Picker } from "../ui/picker";
import { Switch } from "../ui/switch";
import { DraftText } from "./DraftText";
import { SchemaEditor } from "./SchemaEditor";
import { StateMapField, useRowFocus } from "./StateMapField";
import { usePlaceholders } from "./usePlaceholders";

// A workflow node's property form: a field for each field its kind lets an edit write, drawn from the workflow's schema
// (lib/nodeFields.ts), and never one for a child slot (a chain's steps, a body, branches, a child workflow), which the
// canvas edits. Each change goes through the DSL's edits and hands the host their result; one they refuse shows its
// reason on the field and changes nothing.

/** An issue the server's check found (POST /v2/workflows/validate): a JSON Pointer into the workflow and what is wrong. */
export type NodeFormIssue = { path: string; code?: string; message: string };

/** What the host knows that a node's fields choose from. `capabilities`: the server's GET /v2/capabilities answer (the
 *  console's `client.capabilities()`), as it is: a decision node's provider is then one of its decision providers and its
 *  model one that provider lists, a model node's tier names the model it runs on, its tools are ticked among those a node
 *  may name, and a call node's tool is one of those call nodes call. With none, each such field is the plain one. */
export type NodeFormOptions = {
  capabilities?: NodeFormCapabilities;
  /** The host's own control to find a tool of a connected app, drawn under a node's tools and a call's tool: an app has
   *  too many to list as choices. `named`: the tools the field names now. `onPick`: adds the tool to a node's tools, or
   *  makes it the call's. */
  findTool?: (props: { named: readonly string[]; onPick: (tool: string) => void }) => React.ReactNode;
};

/** `doc`: the workflow document; `path`: the JSON Pointer of the node to edit, as `workflowGraph` gives it. `onDoc`: called
 *  with the next document and the edit's whole result (a rename's carries `mentions`) after each edit that writes; the form
 *  shows `doc` as it is given, so the host passes the next one back. `readOnly`: the values, with no control. `issues`:
 *  the server's issues for this node and below; each is drawn on the field its path is in, one about the node itself above
 *  the fields, and one about a child node is left to that node's form. */
export type NodeFormProps = {
  doc: WorkflowDocument;
  path: string;
  onDoc: (next: WorkflowDocument, result: EditResult | RenameResult) => void;
  readOnly?: boolean;
  issues?: readonly NodeFormIssue[];
  options?: NodeFormOptions;
  labels?: WorkflowLabels;
  className?: string;
};

export function NodeForm(props: NodeFormProps) {
  // What was typed, refused or renamed belongs to one node: another node's form starts clean.
  const words = useLabels(props.labels);
  return <LabelContext.Provider value={words}><NodeFormAt key={props.path} {...props} /></LabelContext.Provider>;
}

// A node of these kinds given no state is given the workflow's whole state (a prose artifact runs as a report).
const WHOLE_STATE: readonly string[] = [...GENERATIVE_NODE_KINDS, "pick", "artifact"];
// Schema selection and editing stay together. Changing the result name uses the DSL's rename operation.
const basicNames = ["label", "instructions", "state", "as", "requires"];
const advancedNames = new Set(["out", "sopSection", "metadata", "thinking", "context", "tools", "effort", "verify", "tier",
  "budget_usd", "max_turns", "provider", "model", "evidence", "timeoutMs", "retry", "poll", "where", "env", "maxConcurrency"]);
const isTextMap = (value: unknown): value is Record<string, string> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((one) => typeof one === "string");

/** What the last rename of a key left behind: the code that still names the old key, which no edit rewrites. */
type Renamed = { field: string; from: string; mentions: string[] };

const without = (name: string) => (all: Record<string, string>) => {
  if (!(name in all)) return all;
  const { [name]: _, ...rest } = all;
  return rest;
};

function NodeFormAt({ doc, path, onDoc, readOnly = false, issues = [], options, className }: NodeFormProps) {
  const words = useLabels();
  const [drafts, setDrafts] = React.useState<Record<string, string>>({});
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [renamed, setRenamed] = React.useState<Renamed | null>(null);
  // A route's branch rows are keyed by name, so a draft stays with its branch; a rename draws the row anew, and the
  // keyboard follows it there.
  const branchRows = useRowFocus<HTMLElement>(doc, "data-branch");
  // A node that writes under its label (an agent, decide, extract or code node with no `as`) takes no `as` here: one
  // would move what it writes and orphan the readers. Asked of the edits once per document, not on each key typed.
  const underLabel = React.useMemo(() => writesUnderLabel(doc, path), [doc, path]);
  const node = nodeAt(doc, path);
  // What the node's fields read, asked of the edits once per document: the names in each that nothing before the node
  // is known to set, and the fields the run fills placeholders in, which complete one as it is typed.
  // The graph's reading of its decision, once per document too: a judged route's branches, whether a judge or sift asks
  // its out schema's properties. And a route's branch names, either form.
  const reads = React.useMemo(() => {
    const fields = node ? nodeFields(node) : [];
    return {
      unset: node ? unsetReads(doc, path, fields.map((field) => field.name)) : new Map<string, string[]>(),
      fills: new Set(node ? fields.filter((field) => field.input.kind === "text" || field.input.kind === "json").map((field) => field.name).filter((field) => fillsPlaceholders(node, field)) : []),
      branches: node ? judgedBranches(doc, path) : undefined,
      named: node ? routeBranches(doc, path) : undefined,
      asked: node ? asksOutQuestions(doc, path) : false,
    };
  }, [doc, path]);
  if (!node) return <p role="status" className={cn("text-body text-muted-foreground", className)}>{words.noNode}</p>;

  const fields = nodeFields(node).map((field) => {
    const help = `${field.name}Help`;
    return {
      ...field,
      label: Object.hasOwn(words, field.name) ? words[field.name as keyof typeof words] : field.label,
      description: Object.hasOwn(words, help) ? words[help as keyof typeof words] : undefined,
    };
  });
  // An agent with a configured result keeps the compact editor. An empty required
  // format, including a new agent's, must be immediately reachable. Its tools are too, where the host can find one to add.
  const isAdvanced = ({ name, required }: NodeField) => advancedNames.has(name) && !(name === "tools" && options?.findTool) &&
    (!required || (name === "out" && node.node === "agent" && typeof node.out === "string" && !!node.out.trim()));
  const main = fields.filter(field => !isAdvanced(field));
  const rank = (field: NodeField) => basicNames.includes(field.name) ? basicNames.indexOf(field.name) : basicNames.length;
  main.sort((a, b) => rank(a) - rank(b));
  const advanced = fields.filter(field => isAdvanced(field) && (!readOnly || node[field.name] !== undefined));
  const names = fields.map((field) => field.name);
  const placed = new Map<string, string[]>();
  for (const issue of issues) {
    const place = issuePlace(doc, path, issue.path, names);
    if (place !== null) placed.set(place, [...(placed.get(place) ?? []), issue.message]);
  }
  const nodeIssues = placed.get("") ?? [];
  const kind = node.node === "route" && node.valuePath !== undefined ? words.routeByValue : kindLabel(words, String(node.node));
  const branches = reads.branches;
  // A route's branches are edited under the field that decides among them: a judged route's question, a route by value's
  // valuePath, whose text names the branch taken.
  const byValue = node.node === "route" && node.valuePath !== undefined;
  const branchesUnder = byValue ? "valuePath" : "instructions";
  const valuePath = typeof node.valuePath === "string" && node.valuePath.trim() ? node.valuePath : words.valuePath;
  // The schema the node's out names, when its workflow has it: edited under the out field where the node owns it. Where
  // it names none, the field offers to make one (not for a shell call, whose result has a fixed shape).
  const scope = schemaScope(doc, path);
  const outSchema = typeof node.out === "string" && Object.hasOwn(schemasOf(doc, scope), node.out) ? node.out : undefined;
  const criteriaOf = (branch: string): string => {
    const all = node.branches as Record<string, { criteria?: unknown }> | undefined;
    return typeof all?.[branch]?.criteria === "string" ? all[branch].criteria as string : "";
  };
  /** Give the node a schema where its out names none: a judge or sift its first question, a call its tool's own output
   *  schema where the server serves one or else an open schema (its tool's result keeps the fields it has), any other an
   *  empty closed one. */
  const makeSchema = () => {
    let result: EditResult;
    try {
      result = giveOutSchema(doc, path, reads.asked ? addQuestion({ ...EMPTY_SCHEMA }) : (node.node === "call" ? callSchema(node, options?.capabilities) : { ...EMPTY_SCHEMA }));
    } catch (error) {
      if (!(error instanceof EditError)) throw error;
      setErrors((all) => ({ ...all, out: error.message }));
      return;
    }
    setErrors(without("out"));
    onDoc(result.doc, result);
  };
  /** Write a branch's criteria, or say why the edit refused them; true when nothing is left to write. */
  const writeCriteria = (branch: string, text: string): boolean => {
    let result: EditResult;
    try {
      result = setBranchCriteria(doc, path, branch, text.trim() === "" ? undefined : text);
    } catch (error) {
      if (!(error instanceof EditError)) throw error;
      setErrors((all) => ({ ...all, [`branches/${branch}`]: error.message }));
      return false;
    }
    setErrors(without(`branches/${branch}`));
    onDoc(result.doc, result);
    return true;
  };

  /** Rename a branch, `otherwise` and `unsure` following, or say why the edit refused the name; true when it is written. */
  const writeName = (branch: string, text: string): boolean => {
    let result: EditResult;
    try {
      result = renameBranch(doc, path, branch, text);
    } catch (error) {
      if (!(error instanceof EditError)) throw error;
      setErrors((all) => ({ ...all, [`name/${branch}`]: error.message }));
      return false;
    }
    setErrors(without(`name/${branch}`));
    branchRows.renamed(branch, text);
    onDoc(result.doc, result);
    return true;
  };

  /** Write a field's new value with the edit it takes, or show why the edit refused it. */
  const write = (field: NodeField, value: unknown) => {
    if (JSON.stringify(value) === JSON.stringify(node[field.name])) {
      setDrafts(without(field.name));
      setErrors(without(field.name));
      return;
    }
    let result: EditResult | RenameResult;
    try {
      result = editField(doc, path, field.name, value);
    } catch (error) {
      if (!(error instanceof EditError)) throw error;
      setErrors((all) => ({ ...all, [field.name]: error.message }));
      return;
    }
    setDrafts(without(field.name));
    setErrors(without(field.name));
    if ("mentions" in result) setRenamed(result.mentions.length ? { field: field.name, from: String(node[field.name]), mentions: result.mentions } : null);
    onDoc(result.doc, result);
  };
  /** Write what was typed in a field, once the person is done with it; a field left untouched writes nothing. */
  const commit = (field: NodeField, input: FieldInput) => {
    const text = drafts[field.name];
    if (text === undefined) return;
    if (field.name === "requires" && input.kind === "text") {
      const paths = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      write(field, paths.length ? paths : undefined);
      return;
    }
    const read = readDraft(field.label, input, text, words);
    if (!read.ok) setErrors((all) => ({ ...all, [field.name]: read.message }));
    else write(field, read.value);
  };
  const revert = (name: string) => { setDrafts(without(name)); setErrors(without(name)); };

  const renderFields = (group: NodeField[]) => readOnly
      ? <>
          <dl className="space-y-4">{group.filter((field) => field.required || node[field.name] !== undefined).map((field) => <ReadOnlyField key={field.name} field={field} node={node} issues={placed.get(field.name) ?? []} />)}</dl>
          {group === main && branches && (
            <dl data-branch-criteria="" className="space-y-4">
              {branches.map((branch) => (
                <div key={branch} data-branch={branch}>
                  <dt className="caps text-small font-semibold">{format(words.criteria, { name: branch })}</dt>
                  <dd className="mt-1 whitespace-pre-wrap break-words font-mono text-body">{criteriaOf(branch) || <span className="text-muted-foreground">{words.notSet}</span>}</dd>
                </div>
              ))}
            </dl>
          )}
        </>
      : group.map((field) => {
          const raw = node[field.name];
          // Requirements are paths. Keep malformed or multiline entries editable as JSON.
          const paths = field.name === "requires" && (raw === undefined || (Array.isArray(raw) &&
            raw.every((item) => typeof item === "string" && !/[\r\n]/.test(item) && item.trim() === item && item.length)));
          const value = paths ? (raw as string[] | undefined)?.join("\n") : raw;
          const input: FieldInput = paths ? { kind: "text", lines: "many" } : fits(field.input, value) ? field.input : { kind: "json" };
          const fieldIssues = placed.get(field.name) ?? [];
          const error = errors[field.name];
          const messages = [...(error ? [error] : []), ...fieldIssues];
          const mentions = renamed?.field === field.name ? renamed : null;
          const locked = field.name === "as" && underLabel;
          const offered = locked ? undefined : fieldChoices(doc, path, field, value, options?.capabilities, words);
          const choices = offered && (value === undefined || (offered.many ? Array.isArray(value) && value.every((name) => typeof name === "string") : typeof value === "string")) ? offered : undefined;
          // The tools the field names, where it takes a tool and holds what one may.
          const toolsNamed = field.name !== "tools" && field.name !== "tool" ? undefined
            : value === undefined ? [] : field.name === "tool" ? (typeof value === "string" ? [value] : undefined)
              : Array.isArray(value) && value.every((name) => typeof name === "string") ? (value as string[]) : undefined;
          const condition = (field.name === "when" && node.node === "escalate") || (field.name === "until" && node.node === "loop") || field.name === "poll";
          const rule = answerRule(doc, path, field.name, value, words);
          // A node's state, the names its model is given, is a row for each key while it is an object of them.
          const state = field.name === "state" && !locked && (value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value)));
          // A decision node's images, a row for each token while each names its image as text.
          const images = field.name === "images" && (value === undefined || isTextMap(value));
          const unset = reads.unset.get(field.name);
          // A tool call's args, a field for each argument, where its tool's input schema lists them and the args fit it.
          const argsSchema = field.name === "args" && node.via === "tool" && typeof node.tool === "string"
            ? argsSchemaOf(options?.capabilities?.tools?.find((tool) => tool.name === node.tool)?.input_schema) : undefined;
          const args = argsSchema && argsFit(argsSchema, value) ? argsSchema : undefined;
          return (
            <React.Fragment key={field.name}>
              <div data-field={field.name} data-input={input.kind} {...(field.required ? { "data-required": "" } : {})} {...(locked ? { "data-locked": "" } : {})}
                {...(choices ? { "data-choice": choices.many ? "many" : "one" } : rule ? { "data-choice": "rule" } : state ? { "data-choice": "state" } : images ? { "data-choice": "images" } : args ? { "data-choice": "args" } : {})}>
                <Field label={field.label} required={field.required} note={field.description} group={condition || choices?.many || rule || state || images || args ? true : input.kind === "boolean" ? "heading" : undefined}
                  hint={locked ? words.lockedResult : undefined}
                  error={messages.length ? messages.map((message, i) => <span key={i} className="block">{message}</span>) : undefined}
                  warning={unset || mentions ? <>
                    {unset && <span data-unset="" className="block">{format(words.unset, { names: unset.map((name) => `“${name}”`).join(", ") })}</span>}
                    {mentions && <MentionsNotice doc={doc} renamed={mentions} />}
                  </> : undefined}>
                  {locked
                    ? <Input disabled readOnly value="" placeholder={String(node.label)} />
                    : condition
                      ? <ConditionField doc={doc} path={path} field={field.name} value={raw} onValue={next => write(field, next)}
                          json={<FieldControl field={field} input={{ kind: "json" }} value={raw} draft={drafts[field.name]}
                            onDraft={text => setDrafts(all => ({ ...all, [field.name]: text }))}
                            onCommit={() => commit(field, { kind: "json" })} onRevert={() => revert(field.name)} onValue={next => write(field, next)} />} />
                    : choices
                      ? <ChoiceControl field={field} choices={choices} value={value} onValue={(next) => write(field, next)} />
                      : rule
                        ? <RuleControl field={field} rule={rule} value={value} onValue={(next) => write(field, next)}
                          onError={(message) => setErrors(message ? (all) => ({ ...all, [field.name]: message }) : without(field.name))} />
                        : state
                          ? <StateMapField label={field.label} value={value as Record<string, unknown> | undefined} whole={!field.required && WHOLE_STATE.includes(String(node.node))}
                            complete={(prefix, deep) => placeholderCompletions(doc, path, field.name, prefix, deep, words)} onValue={(next) => write(field, next)}
                            extra={isTextMap(node.images) ? Object.keys(node.images).map((token) => ({ value: token, label: token, description: format(words.imageHelp, { name: token }) })) : []}
                            onError={(message) => setErrors(message ? (all) => ({ ...all, [field.name]: message }) : without(field.name))} />
                          : images
                            ? <StateMapField label={field.label} value={value as Record<string, string> | undefined} whole={false} words={{ key: words.imageToken, value: words.image, add: words.addImage, hint: words.imageHint }} json={false}
                              complete={(prefix, deep) => placeholderCompletions(doc, path, field.name, prefix, deep, words)}
                              onValue={(next) => write(field, next && Object.keys(next).length ? next : undefined)}
                              onError={(message) => setErrors(message ? (all) => ({ ...all, [field.name]: message }) : without(field.name))} />
                          : args
                            ? <ArgsField key={String(node.tool)} schema={args} value={value as Record<string, unknown> | undefined} complete={(prefix) => placeholderCompletions(doc, path, field.name, prefix, true, words)}
                              onValue={(next) => write(field, next)}
                              onError={(message) => setErrors(message ? (all) => ({ ...all, [field.name]: message }) : without(field.name))} />
                            : <FieldControl field={field} input={input} value={value} draft={drafts[field.name]}
                              complete={reads.fills.has(field.name) ? (prefix) => placeholderCompletions(doc, path, field.name, prefix, undefined, words) : undefined}
                              onDraft={(text) => setDrafts((all) => ({ ...all, [field.name]: text }))}
                              onCommit={() => commit(field, input)} onRevert={() => revert(field.name)} onValue={(next) => write(field, next)} />}
                </Field>
                {options?.findTool && toolsNamed && <div data-find-tool="" className="pt-2">{options.findTool({
                  named: toolsNamed,
                  onPick: (tool) => { if (!toolsNamed.includes(tool)) write(field, field.name === "tools" ? [...toolsNamed, tool] : tool); },
                })}</div>}
              </div>
              {field.name === "out" && (outSchema !== undefined
                ? <SchemaEditor key={outSchema} doc={doc} path={path} id={outSchema} scope={scope} asked={reads.asked} onDoc={onDoc} />
                : !(node.node === "call" && node.via === "shell") && <div data-new-schema="" className="border-l-2 border-border pl-3">
                  <Button type="button" size="xs" onClick={makeSchema}>{reads.asked ? words.addQuestion : words.addSchema}</Button>
                </div>)}
              {field.name === branchesUnder && reads.named && (
                <section ref={branchRows.box} data-branches="" {...(branches ? { "data-branch-criteria": "" } : {})} aria-label={words.branches} className="space-y-4 border-l-2 border-border pl-3">
                  {reads.named.map((branch) => (
                    <div key={branch} {...branchRows.row(branch)} className="space-y-3">
                      <Field label={format(words.branchName, { name: branch })} note={byValue ? format(words.branchMatch, { path: valuePath }) : words.branchAnswer} error={errors[`name/${branch}`]}>
                        <DraftText one code value={branch} onCommit={(text) => writeName(branch, text)} onRevert={() => setErrors(without(`name/${branch}`))} />
                      </Field>
                      {branches && (
                        <Field label={format(words.criteria, { name: branch })} note={words.branchHelp} error={errors[`branches/${branch}`]}>
                          <DraftText value={criteriaOf(branch)} onCommit={(text) => writeCriteria(branch, text)} onRevert={() => setErrors(without(`branches/${branch}`))} />
                        </Field>
                      )}
                    </div>
                  ))}
                </section>
              )}
            </React.Fragment>
          );
        });
  return (
    <div data-node-form={path} className={cn("space-y-5", className)}>
      <Chip>{kind}</Chip>
      {nodeIssues.length > 0 && (
        <ul data-node-issues="" className="space-y-1 border border-destructive/50 bg-destructive/10 px-3 py-2 font-mono text-small text-destructive-text">
          {nodeIssues.map((message, i) => <li key={i}>{message}</li>)}
        </ul>
      )}
      {renderFields(main)}
      {advanced.length > 0 && (
        <Advanced issue={advanced.find(({ name }) => errors[name] || placed.has(name))?.name}>
          <summary className="cursor-pointer border-t py-3 text-body font-semibold">
            {words.advanced}
            {advanced.some(({ name }) => errors[name] || placed.has(name)) &&
              <span role="alert" className="ml-2 text-small text-destructive-text">{words.advancedIssues}</span>}
          </summary>
          <div className="space-y-5">{renderFields(advanced)}</div>
        </Advanced>
      )}
    </div>
  );
}

function Advanced({ issue, children }: { issue?: string; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDetailsElement>(null);
  const shown = React.useRef(false);
  React.useEffect(() => {
    // A check can answer while someone edits another field. That field keeps the focus.
    const editing = shown.current && ref.current?.closest("[data-node-form]")?.contains(document.activeElement);
    shown.current = true;
    if (!issue || !ref.current) return;
    ref.current.open = true;
    if (!editing) ref.current.querySelector<HTMLElement>(`[data-field="${issue}"] :is(input, textarea, button):not(:disabled)`)?.focus();
  }, [issue]);
  return <details ref={ref}>{children}</details>;
}

/** The control for one field: the schema's type picks it. Text, numbers and JSON keep what is typed until the focus
 *  leaves or Enter is pressed (Ctrl or Cmd with Enter in a field of several lines), so a rename never runs on half a name;
 *  Escape puts the value back. A picker and a switch write at once. `complete`: the names a `{placeholder}` typed in
 *  the field may read, for a field the run fills them in; its list takes the arrow keys, Enter, Tab and Escape while
 *  it is open. */
function FieldControl({ field, input, value, draft, complete, onDraft, onCommit, onRevert, onValue }: {
  field: NodeField; input: FieldInput; value: unknown; draft: string | undefined; complete?: (prefix: string) => Completion[];
  onDraft: (text: string) => void; onCommit: () => void; onRevert: () => void; onValue: (value: unknown) => void;
}) {
  const words = useLabels();
  const text = draft ?? draftOf(input, value);
  const names = usePlaceholders(text, onDraft, complete);
  const keys = (many: boolean) => (event: React.KeyboardEvent) => {
    if (names.onKey(event)) return;
    if (event.key === "Escape") { event.preventDefault(); onRevert(); }
    else if (event.key === "Enter" && (!many || event.metaKey || event.ctrlKey)) { event.preventDefault(); onCommit(); }
  };
  // A text that completes placeholders: its list under it, and the cursor read on each change and move.
  const typed = {
    ...names.attributes, ref: names.ref,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { onDraft(event.target.value); names.look(event.target); },
    onSelect: (event: React.SyntheticEvent<HTMLInputElement | HTMLTextAreaElement>) => names.look(event.currentTarget),
    onBlur: () => { names.close(); onCommit(); },
  };
  const listed = (control: React.ReactElement) => complete ? <div className="relative">{control}{names.list}</div> : control;
  switch (input.kind) {
    case "boolean":
      return <Switch checked={value === true} onChange={onValue} label={field.label} />;
    case "enum": {
      const options = input.options.map((option) => ({ value: option, label: option }));
      // A field the node needs, empty, asks for a pick; one it may leave out reads as left out.
      return <Picker label={field.label} value={typeof value === "string" ? value : ""} placeholder={field.required ? words.pickOne : words.notSet} className="w-full"
        options={field.required ? options : [{ value: "", label: words.notSet }, ...options]} onChange={(next) => onValue(next === "" ? undefined : next)} />;
    }
    case "number":
      // Text with a number keyboard, not type="number": a number field reads "" while it holds what it cannot parse
      // ("1e", "-"), which would remove the field; this one hands the text on, and readDraft refuses it.
      return <Input inputMode={input.integer ? "numeric" : "decimal"} value={text} spellCheck={false}
        onChange={(event) => onDraft(event.target.value)} onBlur={onCommit} onKeyDown={keys(false)} />;
    case "text":
      return listed(input.lines === "one"
        ? <Input value={text} spellCheck={false} {...typed} onKeyDown={keys(false)} />
        : <Textarea value={text} className={field.name === "instructions" ? "font-sans" : undefined}
          placeholder={field.name === "requires" ? words.requiresHint : undefined} rows={Math.min(12, Math.max(3, text.split("\n").length))} {...typed} onKeyDown={keys(true)} />);
    case "json":
      return listed(<Textarea value={text} spellCheck={false} rows={Math.min(10, Math.max(2, text.split("\n").length))} placeholder={input.takes === "array" ? "[ ]" : input.takes === "object" ? "{ }" : undefined}
        className="text-small" {...typed} onKeyDown={keys(true)} />);
  }
}

/** The picker's value for the choice that lets a value off the list be typed, where the field offers one: no tool is
 *  named so. Elsewhere it is a listed value like any other (a route's branch may be named `*`). */
const OTHER = "*";

/** A field whose value is one of a known set: a picker of the set, with Not set first for a field the node may leave
 *  out, and where the set may lack a value, a last choice that opens a text field for it, which writes once the focus
 *  leaves it or Enter is pressed, and under which a value off the set stands with its text; or some of one: a box for
 *  each, a new one ticked going last, and none ticked removing the field, or, with `none`, writing an empty list and
 *  saying what that means. A choice writes at once. */
function ChoiceControl({ field, choices, value, onValue }: { field: NodeField; choices: FieldChoices; value: unknown; onValue: (value: unknown) => void }) {
  const words = useLabels();
  const [typed, setTyped] = React.useState<string>();
  if (choices.many) {
    const ticked = Array.isArray(value) ? (value as string[]) : [];
    return (
      <div className="space-y-2">
        {choices.options.map((option) => (
          <Checkbox key={option.value} value={option.value} label={<span className="font-mono">{option.label}</span>} note={option.description} disabled={option.disabled}
            checked={ticked.includes(option.value)}
            onChange={(event) => {
              const next = event.target.checked ? [...ticked, option.value] : ticked.filter((name) => name !== option.value);
              onValue(next.length || choices.none !== undefined ? next : undefined);
            }} />
        ))}
        {choices.none && ticked.length === 0 && <p className="text-small text-muted-foreground">{choices.none}</p>}
      </div>
    );
  }
  // A value off the list, where one may be typed, stands under that choice with its text.
  const off = choices.other !== undefined && typeof value === "string" && value !== "" && !choices.options.some((option) => option.value === value) ? value : undefined;
  const shown = typed ?? off;
  const done = () => { if (typed !== undefined) { setTyped(undefined); onValue(typed.trim() === "" ? undefined : typed.trim()); } };
  return (
    <div className="space-y-2">
      <Picker label={field.label} value={shown !== undefined ? OTHER : typeof value === "string" ? value : ""} placeholder={field.required ? words.pickOne : words.notSet} className="w-full"
        options={[...(field.required ? [] : [{ value: "", label: words.notSet }]), ...choices.options, ...(choices.other ? [{ value: OTHER, label: choices.other }] : [])]}
        onChange={(next) => next === OTHER && choices.other ? setTyped(typeof value === "string" ? value : "") : onValue(next === "" ? undefined : next)} />
      {shown !== undefined && (
        <Input aria-label={format(words.typed, { name: field.label })} value={shown} spellCheck={false} autoFocus={typed !== undefined} onChange={(event) => setTyped(event.target.value)} onBlur={done}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); setTyped(undefined); }
            else if (event.key === "Enter") { event.preventDefault(); done(); }
          }} />
      )}
    </div>
  );
}

/** A decision node's rule on its answers: a picker of its part among what the node has, and its gte. A part picked
 *  writes at once, with the gte the rule has; one picked for a rule that needs a gte it lacks waits for it. The gte
 *  writes once the focus leaves it or Enter is pressed, with the part picked; empty removes it where the rule may
 *  leave it out. Not set removes the rule. */
function RuleControl({ field, rule, value, onValue, onError }: {
  field: NodeField; rule: AnswerRule; value: unknown; onValue: (value: unknown) => void; onError: (message?: string) => void;
}) {
  const words = useLabels();
  const [held, setHeld] = React.useState<string>();
  const [text, setText] = React.useState<string>();
  const current = value as { [part: string]: unknown; gte?: number } | undefined;
  const named = held ?? (typeof current?.[rule.pick] === "string" ? current[rule.pick] as string : "");
  const done = (next: unknown) => { setHeld(undefined); setText(undefined); onValue(next); };
  const choose = (part: string) => {
    if (part === "") return done(undefined);
    // A gte typed and not yet written goes with the part, when it is a number.
    const read = text === undefined ? undefined : readDraft(words.threshold, { kind: "number", integer: false }, text, words);
    const gte = read?.ok && typeof read.value === "number" ? read.value : current?.gte;
    if (rule.gteNeeded && gte === undefined) { setHeld(part); return onError(); }
    onError();
    done({ [rule.pick]: part, ...(gte !== undefined ? { gte } : {}) });
  };
  const commit = () => {
    if (text === undefined) return;
    const read = readDraft(words.threshold, { kind: "number", integer: false }, text, words);
    if (!read.ok) return onError(read.message);
    if (!named) return onError(format(words.chooseFirst, { part: rule.pick }));
    if (read.value === undefined && rule.gteNeeded) return onError(format(words.needsThreshold, { label: field.label }));
    done({ [rule.pick]: named, ...(read.value !== undefined ? { gte: read.value } : {}) });
  };
  return (
    <div className="space-y-1.5">
      <div className="grid grid-cols-[minmax(0,1fr)_8rem] gap-2">
        <Picker label={rule.pick === "path" ? words.question : `${field.label} ${rule.pick}`} value={named} placeholder={words.notSet} className="w-full"
          options={[{ value: "", label: words.notSet }, ...rule.options]} onChange={choose} />
        <Input aria-label={rule.pick === "path" ? words.keepMinimum : `${field.label} ${words.threshold}`} inputMode="decimal" placeholder={rule.pick === "path" ? words.keepMinimum : words.threshold} spellCheck={false}
          value={text ?? (current?.gte !== undefined ? String(current.gte) : named && rule.minimum !== undefined ? String(rule.minimum) : "")} onChange={(event) => setText(event.target.value)} onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); setHeld(undefined); setText(undefined); onError(); }
            else if (event.key === "Enter") { event.preventDefault(); commit(); }
          }} />
      </div>
      {held !== undefined && <p className="text-small text-muted-foreground">{words.thresholdHelp}</p>}
    </div>
  );
}

/** The code a rename did not rewrite: each node whose code or command still names the old key. */
function MentionsNotice({ doc, renamed }: { doc: WorkflowDocument; renamed: Renamed }) {
  const words = useLabels();
  return (
    <span data-mentions="" className="block">
      {format(words.mentions, { name: renamed.from })}:{" "}
      {renamed.mentions.map((mention, i) => <span key={mention}>{i > 0 && ", "}{stepName(doc, mention)}</span>)}
      .
    </span>
  );
}

/** One field as read only: its name and its value, with the server's issues about it. */
function ReadOnlyField({ field, node, issues }: { field: NodeField; node: WorkflowNodeJson; issues: string[] }) {
  const words = useLabels();
  const value = node[field.name];
  const shown = value === undefined
    ? <span className="text-muted-foreground">{words.notSet}</span>
    : typeof value === "string"
      ? <span className="whitespace-pre-wrap break-words">{value}</span>
      : typeof value === "number" || typeof value === "boolean"
        ? <span className="tabular-nums">{String(value)}</span>
        : <pre className="overflow-x-auto whitespace-pre text-small">{JSON.stringify(value, null, 2)}</pre>;
  return (
    <div data-field={field.name} data-input={fits(field.input, value) ? field.input.kind : "json"} {...(field.required ? { "data-required": "" } : {})}>
      <dt className="caps text-small font-semibold">{field.label}{field.required && <span className="text-destructive-text" aria-hidden> *</span>}</dt>
      <dd className="mt-1 font-mono text-body">{shown}</dd>
      {issues.map((message, i) => <dd key={i} className="mt-1 font-mono text-small text-destructive-text">{message}</dd>)}
    </div>
  );
}
