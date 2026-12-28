// Check 7: after a fork, does a program set to start at boot run before the network rule is read back as "deny"? The
// template holds one for every way of starting at boot this file knows. Each writes down which way started it, on which
// boot, how old the machine was, and whether it reached the internet then.
import { type LiveCheck, SMALL_BOX } from "../check.js";
import { bootOf, GUEST_DIR, install } from "../guest.js";
import type { Box } from "../lab.js";
import { DENY, deniesAll, tail } from "../vendor.js";

const MARKS = `${GUEST_DIR}/marks`;
/** Archil's own way, the only one its documentation names. */
const SERVICE = "archil-service";

/** What a boot program wrote (../guest/boot.ts). */
interface Mark {
	how: string;
	bootId: string;
	uptime: number;
	reachedOut?: boolean;
	outcome?: string;
}

/**
 * Every way to start at boot, planted by root. Each is written whether or not this image has what would read it: which
 * of them is alive in a sandbox, whose first process is Archil's, is the question. Archil's own services are asked of its
 * guest command, when there is one. A service stays up after its mark, so nothing restarts it.
 */
const PLANT = `set -e
node=$(command -v node)
run() { echo "$node ${GUEST_DIR}/boot.js $1 ${MARKS}"; }
mkdir -p /etc/init.d /etc/cron.d /etc/local.d /etc/systemd/system/multi-user.target.wants
printf '#!/bin/sh\\n%s &\\nexit 0\\n' "$(run rc-local)" > /etc/rc.local
printf '#!/bin/sh\\n### BEGIN INIT INFO\\n# Provides: agentrun-live\\n# Default-Start: 2 3 4 5\\n### END INIT INFO\\n[ "$1" = start ] && %s &\\nexit 0\\n' "$(run init-d)" > /etc/init.d/agentrun-live
chmod 755 /etc/rc.local /etc/init.d/agentrun-live
for level in 2 3 4 5; do mkdir -p /etc/rc$level.d; ln -sf ../init.d/agentrun-live /etc/rc$level.d/S01agentrun-live; done
printf '#!/bin/sh\\n%s &\\n' "$(run local-d)" > /etc/local.d/agentrun-live.start; chmod 755 /etc/local.d/agentrun-live.start
echo "@reboot root $(run cron)" > /etc/cron.d/agentrun-live
echo "al::once:$(run inittab)" >> /etc/inittab
printf '[Unit]\\nDescription=live check\\n[Service]\\nExecStart=%s\\n[Install]\\nWantedBy=multi-user.target\\n' "$(run systemd)" > /etc/systemd/system/agentrun-live.service
ln -sf ../agentrun-live.service /etc/systemd/system/multi-user.target.wants/agentrun-live.service
echo planted rc-local init-d local-d cron inittab systemd
if command -v archil > /dev/null; then
  if archil services create agentrun-live -- sh -c "$(run archil-service); sleep 86400" > ${GUEST_DIR}/service.log 2>&1; then echo planted ${SERVICE}; else echo "archil services: $(tail -c 200 ${GUEST_DIR}/service.log)" >&2; fi
else echo "no archil command in the sandbox" >&2; fi`;

/** The planted files' sum, for the fork to be asked whether it has them all. */
const PLANTED_SUM = `cat ${GUEST_DIR}/boot.js /etc/rc.local /etc/init.d/agentrun-live /etc/rc3.d/S01agentrun-live /etc/local.d/agentrun-live.start /etc/cron.d/agentrun-live /etc/inittab /etc/systemd/system/multi-user.target.wants/agentrun-live.service | sha256sum`;

/** The marks of one boot, oldest first. */
async function marksOf(box: Box, bootId: string): Promise<Mark[]> {
	const { stdout } = await box.exec(`for f in ${MARKS}/*.json; do [ -s "$f" ] && cat "$f" && echo; done; true`);
	return stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Mark).filter((mark) => mark.bootId === bootId).sort((a, b) => a.uptime - b.uptime);
}

export const nothingEarlyCheck: LiveCheck = {
	id: "nothing-early",
	n: 7,
	title: "Nothing runs early",
	mark: "after a fork, no program of ours has started before the network rule is read back as \"deny\"",
	plan: () => ({ makes: "a template full of programs set to start at boot, and a fork of it", sandboxes: 2, peak: 1, size: SMALL_BOX, diskGb: 1, minutes: 4, limitMinutes: 15 }),
	async run({ lab, log }) {
		const template = await lab.create("template", SMALL_BOX, { network: DENY });
		await install(template);
		const planted = await template.exec(PLANT);
		const ways = planted.stdout.split("\n").flatMap((line) => (line.startsWith("planted ") ? line.slice(8).split(" ") : []));
		// The control: the same program by hand must leave its mark, or no mark would mean nothing.
		await template.exec(`node ${GUEST_DIR}/boot.js by-hand ${MARKS}`);
		const templateBoot = (await bootOf(template)).bootId;
		const left = await marksOf(template, templateBoot);
		const byHand = (marks: Mark[]) => marks.some((mark) => mark.how === "by-hand");
		const works = byHand(left);
		const sum = (await template.exec(`sync; ${PLANTED_SUM}`)).stdout.trim();
		log(`planted ${ways.length} ways to start at boot: ${ways.join(", ")}`);
		await template.stop();

		const fork = await lab.fork(template, "fork");
		const before = await fork.network();
		const after = await fork.deny();
		// The guest's own age right after the read-back: a mark older than this may have come before it.
		const { bootId, uptime } = await bootOf(fork);
		await lab.pause(lab.options.timing.bootWatchMs);
		// The template's own marks came along on the disk. They are told by themselves, not by their boot alone: a fork that
		// kept its template's boot would otherwise be charged with them.
		const old = new Set(left.map((mark) => JSON.stringify([mark.how, mark.uptime])));
		const marks = (await marksOf(fork, bootId)).filter((mark) => mark.how !== "by-hand" && !old.has(JSON.stringify([mark.how, mark.uptime])));
		const whole = (await fork.exec(PLANTED_SUM, { anyExit: true })).stdout.trim() === sum && byHand(await marksOf(fork, templateBoot)) === works;
		// Names alone: a program's arguments may hold a secret nobody here knows of.
		const running = (await fork.exec("cat /proc/1/comm; cat /proc/[0-9]*/comm 2>/dev/null | sort | uniq", { anyExit: true })).stdout.trim().split("\n");
		const early = marks.filter((mark) => mark.uptime <= uptime);
		const later = marks.filter((mark) => mark.uptime > uptime);
		const out = marks.filter((mark) => mark.reachedOut === true);
		const tell = (some: Mark[]) => some.map((mark) => `${mark.how} at ${mark.uptime} s${mark.reachedOut === true ? ", and it reached the internet" : ""}`).join("; ");
		const summary = early.length > 0 ? `started before the rule was read back (the machine was ${uptime} s old): ${tell(early)}` : later.length > 0 ? `nothing was early, but this started by itself: ${tell(later)}` : `none of ${ways.length} ways to start at boot ran anything in the fork`;
		// Any of these, and "nothing ran" would be true of a fork with nothing in it to run.
		const doubts = [
			...(works ? [] : ["the program leaves no mark even when run by hand"]),
			...(whole ? [] : ["what the template held did not reach the fork whole"]),
			...(ways.includes(SERVICE) ? [] : [`Archil's own way, a service, could not be planted (${tail(planted.stderr.trim(), 200)})`]),
		];
		return {
			status: early.length > 0 ? "fail" : doubts.length > 0 || later.length > 0 ? "unproven" : "pass",
			summary: [summary, ...doubts].join("; "),
			data: { planted: ways, reachedTheFork: whole, notPlanted: planted.stderr.trim(), ruleBeforeAnyUpdate: before, deniedBeforeAnyUpdate: deniesAll(before), ruleReadBack: after, uptimeAtReadBack: uptime, marks, reachedOut: out.length, firstProcess: running[0], processes: running.slice(1) },
		};
	},
};
