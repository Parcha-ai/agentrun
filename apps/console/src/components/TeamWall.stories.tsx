import type { Meta, StoryObj } from "@storybook/react-vite";
import { LiveRun } from "./LiveRun";
import { CAPS, madeClient, madeRow, madeRun, madeStart, madeTeam } from "@/lib/team.fixture";
import type { Run } from "@/lib/v2";

// The page of a run that leads others, in the three sizes its workers' tiles have.
const NAMES: Record<string, string> = { "tech-lead": "Tech lead", coder: "Coder" };
const show = (lead: Run, workers: Run[], rows?: Parameters<typeof madeClient>[2]) => (
  <div className="h-dvh"><LiveRun v2={madeClient(lead, workers, rows)} runId={lead.run_id} caps={CAPS} agentName={(id) => NAMES[id] ?? id} /></div>
);
const team = () => madeTeam(Date.now());
const meta: Meta = { title: "Runs/Team", parameters: { layout: "fullscreen" } };
export default meta;
type Story = StoryObj;

const usedUp = () => madeRun("used-up", { ...team().working, run_id: "run-used-up", team: { lead: "lead", name: "used-up" }, status: "input_required", state: "idle", pending: { kind: "stopped", reason: "plan_limit_reached", message: "The plan's limit is reached." } } as Partial<Run>);
export const Three: Story = { render: () => { const t = team(); return show(t.lead, [t.working, t.asleep, t.done]); } };
export const ThreeOneAsks: Story = { render: () => { const t = team(); return show(t.lead, [t.working, t.asks, t.failed]); } };
export const One: Story = { render: () => { const t = team(); return show(t.lead, [t.working]); } };
export const Four: Story = { render: () => { const t = team(); return show(t.lead, [t.working, t.asks, t.asleep, t.done]); } };
export const Approval: Story = { render: () => {
  const t = team();
  return show(t.lead, [t.working, { ...t.asks, pending: { kind: "approval", id: "a1", tool: "email_send", call_id: "c1", args_preview: JSON.stringify({ to: "support@example.com", subject: "Your refund" }), requested_at: new Date().toISOString() } } as Run]);
} };
export const Five: Story = { render: () => { const t = team(); return show(t.lead, [t.asks, t.failed, t.working, t.asleep, t.done]); } };
const MODULES = "cart orders refunds invoices shipping tracking returns stock search catalog reviews coupons gift-cards taxes currency address sign-in profile emails receipts exports imports webhooks alerts audit limits roles teams billing plans trials usage reports charts filters uploads media maps help footer".split(" ");
export const Forty: Story = { render: () => {
  const t = team(), all = [t.working, t.done, t.working, t.done, t.asleep, t.done];
  return show(t.lead, MODULES.map((name, i) => ({ ...(i === 17 ? t.asks : i === 9 ? t.failed : all[i % all.length]!), run_id: `run-${name}`, team: { lead: "lead", name } })));
} };
/** A worker's own page: the way back to its lead stands first. */
export const Worker: Story = { render: () => {
  const t = team();
  return <div className="h-dvh"><LiveRun v2={madeClient(t.lead, [t.working])} runId={t.working.run_id} caps={CAPS} agentName={(id) => NAMES[id] ?? id} /></div>;
} };
/** A worker that never had a run says why. */
export const OneDidNotStart: Story = { render: () => {
  const t = team();
  return <div className="h-dvh"><LiveRun v2={madeClient(t.lead, [t.working, t.asleep, t.done], undefined, { listTriggers: async () => ({ triggers: [madeStart("stock-count", "No computer was free.")] }) })} runId="lead" caps={CAPS} agentName={(id) => NAMES[id] ?? id} /></div>;
} };
/** Its workers are done, and no wake brings the lead their news any more. */
export const LeadNotWoken: Story = { render: () => {
  const t = team(), lead = madeRun("lead", { ...t.lead, wake: undefined, wake_missed: { at: new Date(Date.now() - 300_000).toISOString(), reason: "The run failed: no wake goes on with it." } } as Partial<Run>);
  return show(lead, [t.done]);
} };
/** One worker waits for its person, and no other works. */
export const LeadWaits: Story = { render: () => {
  const t = team();
  return show(t.lead, [{ ...t.asks, pending: { kind: "approval", id: "a1", tool: "email_send", call_id: "c1", args_preview: JSON.stringify({ to: "support@example.com", subject: "Your refund" }), requested_at: new Date().toISOString() } } as Run, t.done]);
} };
/** A worker whose turn broke off rests while a wake of its own opens it again. */
export const OneGoesOnByItself: Story = { render: () => {
  const t = team();
  return show(t.lead, [t.working, { ...t.asleep, status: "input_required", pending: { kind: "stopped", broke_off: true, message: "The model stopped answering." }, wake: { trigger_id: "t2", why: "look at the review again", at: new Date(Date.now() + 5_400_000).toISOString() } } as Run, t.done]);
} };
/** One waits for a free place, and one was cancelled. */
export const OneWaitsForAPlace: Story = { render: () => {
  const t = team();
  return show(t.lead, [t.working, { ...t.asleep, status: "queued", state: "working", wake: undefined, ended_at: null, cost: { ...t.asleep.cost!, usd: null } } as Run, { ...t.failed, status: "cancelled", error: null }]);
} };
/** What a person has to settle, amber (a used-up model login), beside what went wrong, red. */
export const OneLoginUsedUp: Story = { render: () => { const t = team(); return show(t.lead, [usedUp(), t.failed, t.working]); } };
/** The lead itself asks: it is answered in its strip. */
export const LeadAsks: Story = { render: () => {
  const t = team(), lead = madeRun("lead", { ...t.lead, status: "input_required", state: "waiting", wake: undefined, pending: { kind: "question", question: "Two workers want the same file. Which goes first?", asked_at: new Date().toISOString() } } as Partial<Run>);
  return show(lead, [t.working, t.done], { lead: [madeRow("tool_use", "Started a worker", { tool_name: "team" })] });
} };
