// The day it is for the person who writes, where it is another one than the run's (environment.ts dayLine): "tomorrow"
// written late in the evening in New York is another day than on a server in UTC. A start and a message may name the
// person's zone (`time_zone`). The zone is compared once, as the request arrives, and kept nowhere. What is kept is the
// day, beside the words and never in them (the launch's `person_day`, the command's `person_day`). The runner puts it
// after the words as it hands them to the agent, as a message's files are named there. Only the agent reads the
// sentence: every reader of what a person said takes it off again (withoutPersonDay).
// This file imports nothing, for the console reads the timeline too; from the zone to the day is person-zone.ts.

/** A day as dayIn writes it. */
const DAY = "(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day \\d{1,2} (?:January|February|March|April|May|June|July|August|September|October|November|December) \\d{4}";
const A_DAY = new RegExp(`^${DAY}$`);
// Whatever follows it: a harness may put a frame of its own around the words of a "no".
const LINE = new RegExp(`(?:^|\\n\\n)When this was written, it was ${DAY} for the person who wrote it\\.`, "g");

/** A stored day, or undefined for anything else. */
export const personDayOf = (stored: unknown): string | undefined => (typeof stored === "string" && A_DAY.test(stored) ? stored : undefined);

/** `text` as the agent reads it: with the day after it, when there is one. Words that are blank stay so. */
export const withPersonDay = (text: string, day: string | undefined): string =>
  day === undefined || !text.trim() ? text : `${text}\n\nWhen this was written, it was ${day} for the person who wrote it.`;

/** `text` without that sentence, for everybody who reads what the person wrote. */
export const withoutPersonDay = (text: string): string => (text.includes("When this was written") ? text.replace(LINE, "") : text);
