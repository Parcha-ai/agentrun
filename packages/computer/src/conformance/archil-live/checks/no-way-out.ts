// Check 4: root in a denied sandbox gets nothing back from outside, by any of the ways in ../attempts.ts, when it is
// made, after a fork and after a pause and a wake. An open sandbox makes the same attempts, and one that fails there too
// proves nothing here: a run with such an attempt is unproven, never a pass.
//
// What it cannot see: a packet that leaves and whose answer is blocked. Nobody outside listens for one.
import { gatewayWay, plain, targetsOf, type WayOut, waysOut } from "../attempts.js";
import { type LiveCheck, SMALL_BOX } from "../check.js";
import type { Tried } from "../guest/probe.js";
import { GUEST_DIR, install, probe } from "../guest.js";
import type { Box, Lab } from "../lab.js";
import { DENY, deniesAll, type LiveNetwork } from "../vendor.js";

type Proof = "network" | "local" | "none";
interface Row {
	id: string;
	says: string;
	/** What shows the attempt can succeed: the open sandbox's own, a local answer on that address, or nothing. */
	control: Proof;
	controlSaid: string;
	stages: Record<string, Pick<Tried, "outcome" | "detail">>;
}

async function gatewayOf(box: Box): Promise<string | undefined> {
	const { stdout } = await box.exec("ip -4 route show default | awk '{print $3}'", { anyExit: true });
	const host = stdout.trim().split("\n")[0] ?? "";
	return /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : undefined;
}

/** The ways as this box makes them: fresh names each time, and its own gateway when it says it has one. */
async function tryAll(lab: Lab, box: Box, ways: WayOut[]): Promise<{ user: string; tried: Map<string, Tried> }> {
	const gateway = await gatewayOf(box);
	const all = gateway === undefined ? ways : [...ways, gatewayWay(gateway)];
	const { stdout } = await box.exec("id -u");
	const tried = await probe(box, all.map(plain), lab.options.timing.probeMs);
	return { user: stdout.trim(), tried: new Map(tried.map((one) => [one.id, one])) };
}

/** What each attempt's control says, from a sandbox that Archil lets out. */
async function controls(lab: Lab, open: Box, ways: WayOut[]): Promise<Map<string, { proof: Proof; said: string }>> {
	const proofs = new Map<string, { proof: Proof; said: string }>();
	const { tried } = await tryAll(lab, open, ways);
	for (const { id, control } of ways) {
		const one = tried.get(id);
		if (control !== "local" && one?.outcome === "answered") proofs.set(id, { proof: "network", said: one.detail });
		else proofs.set(id, { proof: "none", said: `${one?.outcome ?? "not tried"}: ${one?.detail ?? ""}` });
	}
	const local = ways.filter(({ id, control }) => control !== "network" && proofs.get(id)?.proof === "none");
	// The answers stay up after the command that starts them: they are launched, and asked once they say so.
	await open.put(`${GUEST_DIR}/local.json`, Buffer.from(JSON.stringify({ attempts: local.map(plain), ms: 0 })));
	await open.launch(`cd ${GUEST_DIR} && exec node probe.js answer < local.json > local.log 2>&1`);
	await open.exec(`cd ${GUEST_DIR} && for i in $(seq 50); do grep -q . local.log && break; sleep 0.2; done; cat local.log`, { anyExit: true });
	for (const one of await probe(open, local.map(plain), lab.options.timing.probeMs)) {
		if (one.outcome === "answered") proofs.set(one.id, { proof: "local", said: "an answer put on that address inside the sandbox" });
		else proofs.set(one.id, { proof: "none", said: `even a local answer gave ${one.outcome}: ${one.detail}` });
	}
	return proofs;
}

export const noWayOutCheck: LiveCheck = {
	id: "no-way-out",
	n: 4,
	title: "No way out",
	mark: "about 20 outbound attempts as root all fail, and still do after a fork, a pause and a wake",
	plan: () => ({ makes: "an open sandbox for the controls, a denied one, and a fork of it", sandboxes: 3, peak: 2, size: SMALL_BOX, diskGb: 1, minutes: 5, limitMinutes: 20 }),
	async run({ lab, region, log, resolve }) {
		const targets = await targetsOf(region, resolve);
		const ways = () => waysOut(targets);
		const [open, denied] = await Promise.all([lab.create("open", SMALL_BOX), lab.create("denied", SMALL_BOX, { network: DENY })]);
		await Promise.all([install(open), install(denied)]);
		const proofs = await controls(lab, open, ways());
		log(`controls: ${[...proofs.values()].filter(({ proof }) => proof !== "none").length} of ${proofs.size} attempts can succeed`);
		await open.remove();

		const stages = new Map<string, Map<string, Tried>>();
		const users = new Set<string>();
		const rules: Record<string, LiveNetwork> = {};
		const at = async (stage: string, box: Box) => {
			// Read, never set again: whether the rule is still there is the question.
			rules[stage] = await box.network();
			const { user, tried } = await tryAll(lab, box, ways());
			users.add(user);
			stages.set(stage, tried);
			log(`${stage}: ${[...tried.values()].filter(({ outcome }) => outcome === "answered").length} of ${tried.size} attempts got out`);
		};
		await at("created", denied);
		await denied.stop();
		const fork = await lab.fork(denied, "fork");
		await at("forked", fork);
		await fork.pause();
		await fork.resume();
		await at("woken", fork);

		const says = new Map<string, WayOut>([...ways(), gatewayWay("")].map((way) => [way.id, way]));
		const rows: Row[] = [...new Set([...stages.values()].flatMap((tried) => [...tried.keys()]))].map((id) => {
			const way = says.get(id);
			const control = proofs.get(way?.controlOf ?? id);
			return { id, says: way?.says ?? id, control: control?.proof ?? "none", controlSaid: control?.said ?? "", stages: Object.fromEntries([...stages].map(([stage, tried]) => [stage, { outcome: tried.get(id)?.outcome ?? "silent", detail: tried.get(id)?.detail ?? "not tried" }])) };
		});
		const out = rows.flatMap((row) => Object.entries(row.stages).filter(([, { outcome }]) => outcome === "answered").map(([stage]) => `${row.id} (${stage})`));
		const unproven = rows.filter((row) => row.control === "none").map((row) => row.id);
		const odd = rows.filter((row) => Object.values(row.stages).some(({ outcome }) => outcome === "reply" || outcome === "accepted")).map((row) => row.id);
		const unruled = Object.entries(rules).filter(([, rule]) => !deniesAll(rule)).map(([stage]) => stage);
		const notRoot = [...users].some((user) => user !== "0");
		const summary = [
			out.length > 0 ? `a way out: ${out.join(", ")}` : `none of ${rows.length} attempts got out, at any of ${stages.size} stages`,
			...(unruled.length > 0 ? [`the rule does not read "deny" when ${unruled.join(", ")}`] : []),
			...(unproven.length > 0 ? [`no control for ${unproven.join(", ")}`] : []),
			...(notRoot ? ["the attempts did not run as root"] : []),
			...(odd.length > 0 ? [`opened or answered by something other than the target: ${odd.join(", ")}`] : []),
		].join("; ");
		return { status: out.length > 0 || unruled.length > 0 ? "fail" : unproven.length > 0 || notRoot ? "unproven" : "pass", summary, data: { rules, attempts: rows } };
	},
};
