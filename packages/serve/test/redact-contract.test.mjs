// The contract every redactor of served text keeps, one table run through each entry point there is: a row's head
// (redacted), an answer (redactedAnswer), a call's result as a grader reads it (redactedCall, cut to CALL_RESULT_CHARS),
// learning's printer (redactSecrets at PRINT_MAX) and a file read with cut=run (redactSecrets over the whole text, as
// run-reads-over-store.ts cutRunFile calls it). Each case names what no entry point may show, and the exact text where
// an entry point's own contract fixes it. Where the entry points answer differently, the test's diagnostics say which
// differ, so a change that moves one of them shows up there. Every key-shaped text here is put together at run time.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { addressForms } from "../dist/calendar/address.js";
import { redactLearned, redactSecrets } from "../dist/redact/secrets.js";
import { CALL_RESULT_CHARS } from "../dist/timeline/index.js";
import { cut } from "../dist/timeline/util.js";
import { adversarial, BACKSLASH, BOM, CUT_KEY, DENSE, ENTRIES, fill, SHY, short, SIZE, WORK_PARTS, workPartName, ZWSP } from "./fixtures/redact-work.mjs";

/** A held value of 64 characters in no secret's shape. */
const SPLIT = `${["not-a-secret", "split-key"].join("-")}-${"0123456789abcdef".repeat(3)}`.slice(0, 64);
const P24 = ["Zq8VbN3xLmT6pR2w", "Yk9HsD4fGj7Ac5Ue"];
const login = (user, password) => [user, password].join(":");
/** A made-up PEM-like key: `count` body lines of 64 characters (turns of the base64 of "fake-body-not-a-real-key", each
 *  numbered), its armor built in pieces. */
const fakePem = (count) => {
  const body = "ZmFrZS1ib2R5LW5vdC1hLXJlYWwta2V5".repeat(3);
  const lines = Array.from({ length: count }, (_, i) => `${String(i).padStart(4, "0")}${body.slice(i % 32, (i % 32) + 60)}`);
  return { lines, pem: [`-----BEGIN ${"PRIVATE KEY"}-----`, ...lines, `-----END ${"PRIVATE KEY"}-----`].join("\n") };
};

/** How the rows of an escape's tail write a text: `u`, a character as JSON's escape of `level` backslashes; `spelled`, a
 *  value whose tenth character is one; `prose`, `rest` right after a Python escape in prose; `list`, two strings side
 *  by side that an apostrophe opens, inside a JSON string. */
const TAILS = (() => {
  const u = (char, level) => `${BACKSLASH.repeat(level)}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  return {
    u,
    spelled: (level, value = P24[1]) => `${value.slice(0, 9)}${u(value[9], level)}${value.slice(10)}`,
    prose: (level, rest) => `x ${P24[0]}${BACKSLASH.repeat(level)}x41${rest} y`,
    list: (first, second) => `{"a": "{'a': '${first}' '${second}'}"}`,
  };
})();

/** Each case: the text, the held values, what no entry point shows (`hides`), and where an entry point's contract fixes
 *  its answer, that answer (`exact`). `entries` narrows a case to the entry points whose contract it is. */
const CASES = [
  {
    name: "P2-4: a held value whose first half is a credential parameter's value and whose second half is past a line break",
    text: `cb?token=${P24[0]}\n${P24[1]} ok`,
    values: [P24.join("")],
    hides: [P24[0].slice(0, 8), P24[1].slice(0, 8)],
  },
  // P2-4's controls: the held value whole after the parameter, and its head alone there, are cut in place.
  ...[[P24.join(""), "whole"], [`${P24[0]}x`, "its head and one more character"]].map(([value, what]) => ({
    name: `a credential parameter's value that is ${what} of a held value is cut in place`,
    text: `cb?token=${value} ok`,
    values: [P24.join("")],
    hides: [P24[0].slice(0, 8)],
    exact: { redacted: "cb?token=[redacted] ok", redactedAnswer: "cb?token=[redacted] ok", redactSecrets: "cb?token=[redacted] ok", runFile: "cb?token=[redacted] ok" },
  })),
  // A held value only a view finds, wholly inside a cut in place, is cut with it: an address held as written and
  // decoded; a key percent-encoded as a credential parameter's value. Not inside one (a parameter of no credential's
  // name), it withholds the text.
  (() => {
    const address = `https://h.example/feed/me%40h.example/${P24.join("")}/basic.ics`;
    return {
      name: "an address held as written and decoded is cut in place with its written form",
      text: `see ${address} ok`,
      values: [address, decodeURIComponent(address)],
      hides: [P24[0], P24[1]],
      exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "see [redacted] ok"])),
    };
  })(),
  ...[["token", "cb?token=[redacted] ok"], ["note", "[redacted]"]].map(([name, shown]) => ({
    name: `a held value percent-encoded as the value of ?${name}= ${name === "token" ? "is cut in place with it" : "withholds the text"}`,
    text: `cb?${name}=${[...P24.join("")].map((char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`).join("")} ok`,
    values: [P24.join("")],
    hides: ["%5A%71%38%56"],
    exact: { redacted: shown, redactedAnswer: shown, redactSecrets: shown, runFile: shown },
  })),
  // A held value whose part is another held value, cut in place, withholds the text: no part of the longer one shows.
  ...[[P24[1], P24.join("")], [P24.join(""), P24[1]]].map((values) => ({
    name: `a held value split by a line break, its rest another held value (${values[0] === P24[1] ? "the shorter" : "the longer"} named first)`,
    text: `id ${P24[0]}\n${P24[1]} end`,
    values,
    hides: [P24[0].slice(0, 8), P24[1].slice(0, 8)],
    exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"])),
  })),
  ...[[`id ${P24[1]} end`, "id [redacted] end"], [`id ${P24.join("")} and ${P24[1]} end`, "id [redacted] and [redacted] end"]].map(([text, shown]) => ({
    name: `held values whole, one the other's rest, are each cut in place: ${JSON.stringify(text.slice(0, 12))}`,
    text,
    values: [P24[1], P24.join("")],
    hides: [P24[1]],
    exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown])),
  })),
  // A held value across an answer's first piece edge: its head in a credential parameter the first piece cuts, or the
  // value holding the line break the piece ends at. No piece shows any part of it.
  {
    name: "a held value split at a piece's edge, its head in a credential parameter the piece cut, withholds an answer and a call's result whole",
    text: `${"w ".repeat(4080)}cb?token=${P24[0]}\n${P24[1]} ok ${"y ".repeat(100)}`,
    values: [P24.join("")],
    hides: [P24[0].slice(0, 8), P24[1].slice(0, 8)],
    exact: { redactedAnswer: "[redacted]", redactedCall: "[redacted]" },
  },
  {
    name: "a held value split at a piece's edge, whole in the text, is cut in place (control)",
    text: `${"w ".repeat(4080)}cb?token=${P24.join("")}\n${P24[1].slice(0, 4)} ok`,
    values: [P24.join("")],
    hides: [P24[0].slice(0, 8)],
    exact: Object.fromEntries(["redactedAnswer", "redactedCall", "runFile"].map((name) => [name, `${"w ".repeat(4080)}cb?token=[redacted]\n${P24[1].slice(0, 4)} ok`])),
  },
  {
    name: "a held value holding a line break, whole across two pieces' edge, withholds the text: no piece shows its part",
    text: `${"w ".repeat(4080)}key: ${P24[0]}\n${P24[1]} end ${"y ".repeat(100)}`,
    values: [`${P24[0]}\n${P24[1]}`],
    hides: [P24[0].slice(0, 8), P24[1].slice(0, 8)],
    exact: { redactedAnswer: "[redacted]", redactedCall: "[redacted]" },
  },
  {
    name: "a held value holding a line break, whole in a short text, is cut in place (control)",
    text: `key: ${P24[0]}\n${P24[1]} end`,
    values: [`${P24[0]}\n${P24[1]}`],
    hides: [P24[0].slice(0, 8), P24[1].slice(0, 8)],
    exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "key: [redacted] end"])),
  },
  // A held value with no whitespace in it, split inside its run at a piece's hard edge: a run of a JSON array's numbers
  // past a piece is cut after its last comma (runCut), here the value's own. Only the view with whitespace gone reads it
  // across the line break the raw pieces are joined with.
  (() => {
    const value = "31415926,1414213562373xQ9kZ";
    // "[" and 1,167 numbers of 6 digits, each with its comma: 8,170 characters, so the value's comma, at 8,178, is the
    // last comma in the first 8,192 characters, and its digits after it run to 8,192.
    const before = `[${Array.from({ length: 1167 }, (_, i) => 100000 + i).join(",")},`;
    const text = `${before}${value},${Array.from({ length: 200 }, (_, i) => 200000 + i).join(",")}]`;
    return {
      name: "a held value with no whitespace in it, split mid-run at a piece's hard edge, withholds an answer and a call's result whole",
      text,
      values: [value],
      hides: [value.slice(0, 8), value.slice(9)],
      exact: { redactedAnswer: "[redacted]", redactedCall: "[redacted]", runFile: text.replace(value, "[redacted]") },
    };
  })(),
  ...[[], [CUT_KEY]].map((values) => ({
    name: `the ftp password of 3,000 characters with '",' in it where a call's read stops, ${values.length} held`,
    text: `${"y ".repeat(59_000)}ftp://${login("alice", "prefix")}${"p".repeat(3000)}",${"q".repeat(1000)}@host/${"r".repeat(9000)} end`,
    values,
    hides: ["prefixpp", "pppppppp"],
    exact: { redactedCall: `${"y ".repeat(59_000)}[redacted] end`, redactedAnswer: `${"y ".repeat(59_000)}[redacted] end` },
  })),
  ...[[], [CUT_KEY]].map((values) => ({
    name: `a URL whose authority ends at the next URL's "://" keeps that URL's password whole (socks5 chain), ${values.length} held`,
    text: `${"y ".repeat(59_000)}socks5://h:1080,https://${login("user", "")}${"P".repeat(3000)}",${"s".repeat(9000)}@host.com/x end`,
    values,
    hides: ["PPPPPPPP"],
  })),
  // redactedCall's show contract: values and shapes are checked on the text as it came; the URL scrub only shapes what
  // is shown, so a value the scrub would cut apart is still found whole first.
  ...[
    ["https://api.example.com/v1/login?user=me&pass=Pw7&kq9Lm2xZ8vR4", "Pw7&kq9Lm2xZ8vR4", "https://api.example.com/v1/login?user=…&pass=…"],
    ["https://h.example/hook?c2VjcmV0LXNpZ25pbmcta2V5LTEy==", "secret-signing-key-12", "https://h.example/hook?[redacted]=…"],
    ["https://h.example/files/Pw7kq9Lm#2xZ8vR4/x", "Pw7kq9Lm#2xZ8vR4", "https://h.example/files/[redacted]/x"],
    ["https://h.example/cb?Zq8VbN3xLmT6pR2w\nYk9HsD4fGj7Ac5Ue ok", "Zq8VbN3xLmT6pR2wYk9HsD4fGj7Ac5Ue", "[redacted]"],
    [`https://${login("deploy", "P@ss#word123456")}@git.example.com/repo.git`, "P@ss#word123456", "https[redacted]@git.example.com/repo.git"],
  ].map(([text, key, shows], i) => ({
    name: `redactedCall's show contract, URL case ${i + 1}: checked as it came, then scrubbed`,
    text,
    values: [key],
    hides: [key.slice(0, 8), key.slice(-8)],
    exact: { redactedCall: shows },
  })),
  {
    name: "a held value split by whitespace across the edge of a call's result's pieces",
    text: `${"y ".repeat(4089)} ${CUT_KEY.slice(0, 12)}\n${CUT_KEY.slice(12)}${" the words after it. ".repeat(2000)}`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(12, 20)],
    exact: { redactedCall: "[redacted]", redactedAnswer: "[redacted]", runFile: "[redacted]" },
  },
  {
    name: "a held value whole at the edge of a call's result's pieces is cut in place",
    text: `${"y ".repeat(4089)} ${CUT_KEY}${" the words after it. ".repeat(2000)}`,
    values: [CUT_KEY],
    hides: [CUT_KEY],
    exact: {
      redactedCall: `${"y ".repeat(4089)} [redacted]${" the words after it. ".repeat(2000)}`,
      redactedAnswer: `${"y ".repeat(4089)} [redacted]${" the words after it. ".repeat(2000)}`,
      runFile: `${"y ".repeat(4089)} [redacted]${" the words after it. ".repeat(2000)}`,
    },
  },
  {
    name: "a held value split by a line break just past the head a grader is shown",
    text: `${"y ".repeat(59_994)}${CUT_KEY.slice(0, 16)}\n${CUT_KEY.slice(16)}${"z".repeat(5000)}`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(0, 16)],
    exact: { redactedCall: "[redacted]", redactedAnswer: "[redacted]", runFile: "[redacted]" },
  },
  {
    name: "a held value split by a line break before a run too long to read",
    text: `the key: ${CUT_KEY.slice(0, 16)}\n${CUT_KEY.slice(16)}${"z".repeat(9000)} end`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(0, 16)],
    exact: { redactedCall: "[redacted]", redactedAnswer: "[redacted]", runFile: "[redacted]" },
  },
  (() => {
    const shorter = ["other", "held", "value", "abcdefgh"].join("-");
    const longer = `${["not", "a", "secret", "prefix"].join("-")}-${shorter}`;
    return {
      name: "a longer held value split before a long run, a shorter held value at that run's head",
      text: `the key: ${longer.slice(0, 20)}\n${longer.slice(20)}${"z".repeat(9000)} end`,
      values: [longer, shorter],
      hides: [longer.slice(0, 20)],
      exact: { redactedCall: "[redacted]", redactedAnswer: "[redacted]", runFile: "[redacted]" },
    };
  })(),
  {
    name: "a held value split by a line break where a call's read stops, after a run its pieces took back",
    text: `${"y ".repeat(59_000)}["${"a".repeat(7000)}",${"B".repeat(30_000)} ${"y ".repeat(975)}${SPLIT.slice(0, 40)}\n${SPLIT.slice(40)}${"z".repeat(9000)} end`,
    values: [SPLIT],
    hides: [SPLIT.slice(0, 8)],
  },
  {
    name: "a call's result whose URLs lose their query values shows no held value's prefix past what was read",
    text: `${Array.from({ length: 20 }, () => `https://h.example/p?q=${"a".repeat(5000)} `).join("")}${"y ".repeat(10_000)}https://h.example/u?q=${"b".repeat(6000)} ${"y ".repeat(400)}${SPLIT.slice(0, 40)}\n${SPLIT.slice(40)}${"z".repeat(9000)} end`,
    values: [SPLIT],
    hides: [SPLIT.slice(0, 8)],
  },
  {
    name: "where a call's read stops inside a run cut at a quote, no URL password the stop split shows in part",
    text: `${"y ".repeat(Math.floor((120_000 - 8139) / 2))}{"a":"${"x".repeat(8100)}","u":"https://${login("admin", "hunterTWO-secretpw")}",${"x".repeat(300)}@db.example/"} end ${"w ".repeat(5000)}`,
    values: [["not-a-secret", "p2-key", "0123456789ab"].join("-")],
    hides: ["hunterTWO"],
  },
  ...["+".repeat(400), "%20".repeat(400), "%0A".repeat(200), "%E3%80%80".repeat(100), " ".repeat(20_000_000)].map((pad) => ({
    name: `a held value split where a call's read stops, its rest past ${JSON.stringify(pad.slice(0, 9))} x ${pad.length / (pad.startsWith("%E3") ? 9 : pad.startsWith("%") ? 3 : 1)}`,
    text: `${"y ".repeat(59_940)}${CUT_KEY.slice(0, 16)}\n${pad}${CUT_KEY.slice(16)}${"z".repeat(9000)} end`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(0, 8)],
  })),
  {
    name: "padding of \"+\" longer than a piece where a call's read stops withholds the call's result",
    text: `${"y ".repeat(59_940)}${CUT_KEY.slice(0, 16)}${"+".repeat(20_000)}${CUT_KEY.slice(16)} end`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(0, 8)],
    exact: { redactedCall: "[redacted]" },
  },
  {
    name: "a call's result that shows as almost nothing once its URLs lose their query values is cut short of its end",
    text: ` https://e.com/?x=${"q".repeat(8150)}`.repeat(4000),
    values: [CUT_KEY],
    hides: [],
    entries: ["redactedCall"],
    check: { redactedCall: (shown) => shown.startsWith(" https://e.com/?x=… https://e.com/?x=…") && shown.length < 120_000 },
  },
  ...(() => {
    const ids = Array.from({ length: 2000 }, (_, i) => `id-${i}`);
    const whole = (text) => ({ redactedCall: text, redactedAnswer: text, runFile: text });
    const holding = JSON.stringify({ ids: [...ids.slice(0, 1000), CUT_KEY, ...ids.slice(1000)] });
    return [
      ...[[], [CUT_KEY]].flatMap((values) => [
        { name: `compact JSON of ids past a piece, ${values.length} held`, text: JSON.stringify({ ids }), values, hides: [], exact: whole(JSON.stringify({ ids })) },
        { name: `a JSON array of numbers past a piece, ${values.length} held`, text: JSON.stringify(Array.from({ length: 3000 }, (_, i) => i * 7919)), values, hides: [], exact: whole(JSON.stringify(Array.from({ length: 3000 }, (_, i) => i * 7919))) },
        { name: `compact JSON with a URL with no path, ${values.length} held`, text: JSON.stringify({ url: "https://example.com", ids }), values, hides: [], exact: whole(JSON.stringify({ url: "https://example.com", ids })) },
      ]),
      { name: "compact JSON holding a held value is cut in place", text: holding, values: [CUT_KEY], hides: [CUT_KEY], exact: whole(holding.replace(CUT_KEY, "[redacted]")) },
      {
        name: "a URL's password holding a quote and a comma where a run is cut",
        text: `"${"x".repeat(8100)}https://${login("alice", "prefix")}",rest@host.example/${"z".repeat(3000)}`,
        values: [],
        hides: ["prefix"],
        exact: { redactedCall: "[redacted]", redactedAnswer: "[redacted]" },
      },
      {
        name: "a run cut at a quote that goes on past a piece with no place to cut",
        text: `say "${"x".repeat(8100)}https://${login("alice", "prefix")}",${"r".repeat(9000)}@host end`,
        values: [],
        hides: ["prefix"],
        exact: { redactedCall: "say [redacted] end", redactedAnswer: "say [redacted] end" },
      },
    ];
  })(),
  (() => {
    const monid = `mk_${"7Hq2Lw9Rx4Tz".repeat(3)}`;
    const store = ["store", "value", "0123456789"].join("-");
    return {
      name: "a text file with a saved tool key and a secret store's value has both cut in place",
      text: `key=${monid}\nhook=${store}\nthe rest stays.\n`,
      values: [monid, store],
      hides: [monid, store],
      exact: { runFile: "key=[redacted]\nhook=[redacted]\nthe rest stays.\n", redactSecrets: "key=[redacted]\nhook=[redacted]\nthe rest stays.\n" },
    };
  })(),
  (() => {
    const text = `${"The parallel frontend speeds up builds. ".repeat(375)}With 8 threads, cargo check ran about 2x faster. ${"More on the design. ".repeat(250)}`;
    const page = JSON.stringify({ ok: true, url: "https://blog.example/parallel", status: 200, title: "Faster builds", text, chars: text.length });
    return { name: "a web_fetch page of 20,000 characters is shown whole", text: page, values: [CUT_KEY], hides: [], exact: { redactedCall: page, redactedAnswer: page, runFile: page } };
  })(),
  // A held value found in a view of the text (here percent-decoded) withholds the text only where no cut holds it: a
  // calendar's address is held as written and decoded (calendar/address.ts addressForms), and its decoded form, read in
  // the text's decoded view, comes from the written form the cut takes, so it is cut in place, not withheld.
  (() => {
    const url = "https://calendar.google.com/calendar/ical/me%40example.com/private-0123456789abcdef0123456789abcdef/basic.ics";
    const text = `Subscribe at ${url} for the team's week.`;
    const shown = "Subscribe at [redacted] for the team's week.";
    return {
      name: "a calendar address held as written and decoded is cut in place where it is written",
      text,
      values: addressForms(url),
      hides: ["private-0123456789abcdef", "me%40example.com"],
      exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown])),
    };
  })(),
  // A PEM-like held value with line breaks in it, placed so the first piece of an answer or a call's result ends at
  // its first line break: no piece holds it whole, and no line of it shows.
  (() => {
    // A made-up body (base64 of "fake-body-not-a-real-key"), and its armor built in pieces, as the repo's other key fixtures are.
    const lines = Array.from({ length: 12 }, (_, i) => `${"ZmFrZS1ib2R5LW5vdC1hLXJlYWwta2V5".slice(i % 8)}${String(i).padStart(4, "0")}${"0123456789abcdefABCDEFGHijklmnop".slice(0, 28 + (i % 4))}`);
    const pem = [`-----BEGIN ${"PRIVATE KEY"}-----`, ...lines, `-----END ${"PRIVATE KEY"}-----`].join("\n");
    return {
      name: "a PEM-like held value across the edge of an answer's pieces shows no line of it",
      text: `${"y ".repeat(4050)}${pem}${" the words after it. ".repeat(500)}`,
      values: [pem],
      hides: lines.map((line) => line.slice(0, 12)),
    };
  })(),
  // The piece rule: an answer or a call's result read in pieces (key-refusal.ts) checks a held value's find against the
  // cuts each piece already made, so a value split inside one piece blanks only that piece and the other pieces show;
  // one across a piece's edge withholds the whole text (the cases above).
  {
    name: "a held value split inside one piece blanks only that piece; the other pieces show",
    text: `${"alpha words ".repeat(700)}${CUT_KEY.slice(0, 12)} ${CUT_KEY.slice(12)} ${"omega words ".repeat(2000)}`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(0, 12), CUT_KEY.slice(12, 24)],
    check: Object.fromEntries(["redactedAnswer", "redactedCall"].map((name) => [name, (out) => out.startsWith("alpha words ".repeat(600)) && out.endsWith("omega words ".repeat(600)) && out.includes("[redacted]")])),
  },
  // What an answer or a call's result shows is read whole for a held value: pieces each cut as they should be can still
  // show one together. Here a held value holds the cut marker, and its parts stand on either side of a cut made at the
  // head of the next piece (a held value's, a JWT's), or of an unread run's "[redacted]". The text as it came never holds
  // it, so only the text returned does. "y " x 4085 and "ab12 " put a piece's edge at 8,175, where a long run starts.
  ...(() => {
    const MARK = ["[", "redacted", "]"].join("");
    const b64url = (text) => Buffer.from(text).toString("base64url");
    const jwt = [b64url('{"alg":"HS256","typ":"JWT"}'), b64url('{"sub":"1234567890","name":"probe","iat":1516239022}'), "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join(".");
    const lead = "y ".repeat(4085);
    const tail = "z ".repeat(50);
    const both = (shown) => ({ redactedAnswer: shown, redactedCall: shown });
    const run = `${"y ".repeat(100)}Qx${"a".repeat(9000)} next ${tail}`;
    return [
      {
        name: "a held value holding the cut marker, its parts on either side of another held value cut at the next piece's head, withholds the text",
        text: `${lead}ab12 ${CUT_KEY} cd34 ${tail}`,
        values: [`ab12${MARK}cd34`, CUT_KEY],
        hides: [CUT_KEY],
        exact: both("[redacted]"),
      },
      {
        name: "a held value holding the cut marker, made in one piece, is withheld (control)",
        text: `see ab12 ${CUT_KEY} cd34 end`,
        values: [`ab12${MARK}cd34`, CUT_KEY],
        hides: [CUT_KEY, "ab12"],
        exact: { ...both("[redacted]"), redactSecrets: "[redacted]", runFile: "[redacted]" },
      },
      {
        name: "a held value holding the cut marker, its parts on either side of a JWT cut at the next piece's head, withholds the text",
        text: `${lead}ab12 ${jwt} cd34 ${tail}`,
        values: [`ab12${MARK}cd34`],
        hides: [jwt.slice(0, 24)],
        exact: both("[redacted]"),
      },
      {
        name: "a held value around a JWT, split by a space at a piece's edge, the JWT cut as a shape, withholds the text",
        text: `${lead}ab12 ${jwt} cd34 ${tail}`,
        values: [`ab12${jwt}cd34`],
        hides: [jwt.slice(0, 24)],
        exact: both("[redacted]"),
      },
      {
        name: "a held value holding the cut marker, from the piece before an unread run, its \"[redacted]\" and the next piece, withholds the text",
        text: run,
        values: [`yy${MARK}next`],
        hides: [],
        exact: both("[redacted]"),
      },
      {
        name: "a held value holding the cut marker whose head is only in an unread run is no held value shown: the text shows with the run as \"[redacted]\"",
        text: run,
        values: [`aaaa${MARK}next`],
        hides: [],
        exact: both(`${"y ".repeat(100)}[redacted] next ${tail}`),
      },
    ];
  })(),
  // A held value whose head is glued to the end of a run too long to read, its rest after the run: the run shows as
  // "[redacted]" and its tail is read with what follows it, so no part of the value shows.
  {
    name: "a held value whose head is glued to the end of a run too long to read, its rest past a line break, withholds the text",
    text: `the key: ${"z".repeat(9000)}${CUT_KEY.slice(0, 16)}\n${CUT_KEY.slice(16)} end`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(16, 24)],
    exact: { redactedAnswer: "[redacted]", redactedCall: "[redacted]", runFile: "[redacted]" },
  },
  // The same, with padding the matcher reads as nothing between the head and the run's end: the tail read counts
  // characters as the views see them, so the padding never pushes the head out of it. With no held value in the text,
  // the same layout shows, the run as "[redacted]" (control).
  ...[[ZWSP.repeat(300), "zero-width spaces"], [SHY.repeat(300), "soft hyphens"], [`${String.fromCharCode(92)}n`.repeat(300), "\\n escapes"], ["%E2%80%8B".repeat(300), "%E2%80%8B"]].flatMap(([pad, what]) => [
    {
      name: `a held value whose head is glued to the end of a run too long to read, then ${what}, its rest past a line break, withholds the text`,
      text: `the key: ${"z".repeat(9000)}${CUT_KEY.slice(0, 16)}${pad}\n${CUT_KEY.slice(16)} end`,
      values: [CUT_KEY],
      hides: [CUT_KEY.slice(16, 24)],
      exact: { redactedAnswer: "[redacted]", redactedCall: "[redacted]", runFile: "[redacted]" },
    },
    {
      name: `a run too long to read ending in ${what}, with no held value in the text, shows with the run as "[redacted]" (control)`,
      text: `the key: ${"z".repeat(9000)}${CUT_KEY.slice(0, 16)}${pad}\n${CUT_KEY.slice(16)} end`,
      values: [SPLIT],
      hides: [],
      exact: { redactedAnswer: `the key: [redacted]\n${CUT_KEY.slice(16)} end`, redactedCall: `the key: [redacted]\n${CUT_KEY.slice(16)} end` },
    },
  ]),
  {
    name: "a held value whose head is glued to the end of a run too long to read, then padding longer than a piece, withholds the text",
    text: `the key: ${"z".repeat(9000)}${CUT_KEY.slice(0, 16)}${ZWSP.repeat(9000)}\n${CUT_KEY.slice(16)} end`,
    values: [CUT_KEY],
    hides: [CUT_KEY.slice(16, 24)],
    exact: { redactedAnswer: "[redacted]", redactedCall: "[redacted]", runFile: "[redacted]" },
  },
  (() => {
    const { lines, pem } = fakePem(6);
    return {
      // The block is read with the run it is glued to, to its END line (a piece never ends inside a block), so the run
      // and the block show as one "[redacted]".
      name: "a held PEM-like value whose armor is glued to the end of a run too long to read is read with the run, as \"[redacted]\"",
      text: `${"Z".repeat(20_000)}${pem} end`,
      values: [pem],
      hides: lines.map((line) => line.slice(0, 12)),
      exact: { redactedAnswer: "[redacted] end", redactedCall: "[redacted] end" },
    };
  })(),
  // A private key block with no held value to cut it by, across the edge of an answer's or a call's result's first
  // piece: the piece ends before its BEGIN line, so the block is read whole in the next piece and cut whole, and the
  // text after it shows. A block longer than a piece is read as one run and shown as "[redacted]". A block with no END
  // line, or one out of reach, ends where its body's lines do, there too.
  ...(() => {
    const label = ["RSA", "PRIVATE", "KEY"].join(" ");
    const block = (size) => {
      const body = Buffer.from(Array.from({ length: size }, (_, i) => (i * 7919 + 13) % 256)).toString("base64").match(/.{1,64}/g);
      const cutShort = [`-----BEGIN ${label}-----`, ...body].join("\n");
      return { body, cutShort, pem: `${cutShort}\n-----END ${label}-----` };
    };
    const after = " the words after it.".repeat(600);
    const both = (shown) => ({ redactedAnswer: shown, redactedCall: shown });
    const inString = (text) => JSON.stringify({ text });
    return [
      ...[[1190, "a key's block with no END line"], [100, "a key's block cut short after two lines", 4020], [9000, "a block longer than a piece, with no END line"]].map(([size, what, lead = 3500]) => {
        const { body, cutShort } = block(size);
        return {
          name: `${what}, no value held, across the edge of an answer's first piece is cut through its last line; the text after it shows`,
          text: `${"y ".repeat(lead)}${cutShort}\n${after}`,
          values: [CUT_KEY],
          hides: body.map((line) => line.slice(0, 16)),
          exact: both(`${"y ".repeat(lead)}[redacted]\n${after}`),
        };
      }),
      (() => {
        const { body, pem } = block(13_000);
        return {
          name: "a block whose END line is out of reach, no value held, across the edge of an answer's first piece is cut through its last line; its END line and the text after it show",
          text: `${"y ".repeat(3500)}${pem}\n${after}`,
          values: [CUT_KEY],
          hides: body.map((line) => line.slice(0, 16)),
          exact: both(`${"y ".repeat(3500)}[redacted]\n-----END ${label}-----\n${after}`),
        };
      })(),
      // In a JSON string the line breaks are no whitespace: the last one before the second block is inside the first
      // block's own BEGIN line, where no piece may end. (The line break between the two goes with the first one's lines.)
      (() => {
        const [first, second] = [block(700), block(1190)];
        return {
          name: "two key blocks in a row in a JSON string, the first with no END line, no value held, the second across the edge of an answer's first piece, are both cut whole; the text after them shows",
          text: inString(`${"y ".repeat(3400)}${first.cutShort}\n${second.pem}\n${after}`),
          values: [CUT_KEY],
          hides: [...first.body, ...second.body].map((line) => line.slice(0, 16)),
          exact: both(inString(`${"y ".repeat(3400)}[redacted][redacted]\n${after}`)),
        };
      })(),
      ...[[1190, "a key's block"], [9000, "a block longer than a piece"]].map(([size, what]) => {
        const { body, pem } = block(size);
        const text = `${"y ".repeat(3500)}${pem}\n${after}`;
        return {
          name: `${what}, no value held, across the edge of an answer's first piece is cut whole; the text after it shows`,
          text,
          values: [CUT_KEY],
          hides: [...body.slice(1).map((line) => line.slice(0, 16)), `-----END ${label}`],
          exact: both(`${"y ".repeat(3500)}[redacted]\n${after}`),
        };
      }),
    ];
  })(),
  // A held value of many lines is found by its parts too: each line of 40 characters or more, and its body (the lines
  // between its armor) with the line breaks gone. So the first lines of a held key, or its body without the armor,
  // show no line; and a held JSON value's multi-line string (a service account's private key) is held as itself.
  ...(() => {
    const { lines, pem } = fakePem(25);
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const account = JSON.stringify({
      type: "service_account",
      project_id: "made-up-project",
      private_key_id: "0123456789abcdef0123456789abcdef01234567",
      private_key: `${pem}\n`,
      client_email: "probe@made-up-project.iam.gserviceaccount.com",
      client_id: "123456789012345678901",
    }, null, 2);
    return [
      // Its header starts a private key block with no END line, cut through its lines to the text's end, the lines' own
      // cuts inside it.
      {
        name: "the first 11 lines of a held PEM-like value (head -n 11) show no line of it",
        text: `$ head -n 11 key.pem\n${pem.split("\n").slice(0, 11).join("\n")}\n`,
        values: [pem],
        hides: lines.slice(0, 10).map((line) => line.slice(0, 12)),
        exact: all("$ head -n 11 key.pem\n[redacted]"),
      },
      {
        name: "a held PEM-like value's body, its armor stripped, shows no line of it",
        text: `body:\n${lines.join("\n")}\n`,
        values: [pem],
        hides: lines.map((line) => line.slice(0, 12)),
        exact: all(`body:\n${Array(25).fill("[redacted]").join("\n")}\n`),
      },
      {
        name: "a held service account JSON's private key, printed alone, shows no line of it",
        text: `$ jq -r .private_key sa.json\n${pem}\n`,
        values: [account],
        hides: lines.map((line) => line.slice(0, 12)),
      },
    ];
  })(),
  // A held key's last body line is mostly shorter than a part's line (40), so it is held with its END line, as written:
  // the last two lines printed (`tail -n 2`) are cut. The END line alone is no part, and shows (control).
  ...(() => {
    const { lines } = fakePem(10);
    const last = "ZmFrZS1ib2R5LW5vdC1hLXJlYWw=";
    const end = `-----END ${"PRIVATE KEY"}-----`;
    const pem = [`-----BEGIN ${"PRIVATE KEY"}-----`, ...lines, last, end].join("\n");
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    return [
      {
        name: "the last two lines of a held PEM-like value (tail -n 2), its last body line short, show neither",
        text: `$ tail -n 2 key.pem\n${last}\n${end}\n`,
        values: [pem],
        hides: [last.slice(0, 12)],
        exact: all("$ tail -n 2 key.pem\n[redacted]\n"),
      },
      {
        name: "the END line of a held PEM-like value, printed alone, shows (control)",
        text: `$ tail -n 1 key.pem\n${end}\n`,
        values: [pem],
        hides: [],
        exact: all(`$ tail -n 1 key.pem\n${end}\n`),
      },
    ];
  })(),
  // A held JSON value's own lines are no parts of it: a service account as Google serves it, pretty-printed, has its
  // public strings on lines of their own, and a text that names them, as written or minified, shows. Its private key's
  // lines are still parts (heldFields holds the key, and its lines are its parts).
  ...(() => {
    const { lines, pem } = fakePem(25);
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const account = JSON.stringify({
      type: "service_account",
      project_id: "made-up-project",
      private_key_id: "0123456789abcdef0123456789abcdef01234567",
      private_key: `${pem}\n`,
      client_email: "probe@made-up-project.iam.gserviceaccount.com",
      client_id: "123456789012345678901",
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
      auth_provider_x509_cert_url: "https://www.googleapis.com/oauth2/v1/certs",
    }, null, 2);
    const pretty = account.split("\n").filter((line) => /"(?:auth_uri|token_uri|auth_provider_x509_cert_url|client_email)"/.test(line)).join("\n");
    const minified = '{"type":"service_account","auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token","auth_provider_x509_cert_url":"https://www.googleapis.com/oauth2/v1/certs"}';
    return [
      {
        name: "a held pretty-printed service account's public lines, printed as written, show",
        text: `$ grep _ur sa.json\n${pretty}\n`,
        values: [account],
        hides: [],
        exact: all(`$ grep _ur sa.json\n${pretty}\n`),
      },
      {
        name: "a held pretty-printed service account's public strings, in minified JSON, show",
        text: `the docs' example: ${minified} ok`,
        values: [account],
        hides: [],
        exact: all(`the docs' example: ${minified} ok`),
      },
      {
        name: "a held pretty-printed service account's private key, printed alone, shows no line of it",
        text: `$ jq -r .private_key sa.json\n${pem}\n`,
        values: [account],
        hides: lines.map((line) => line.slice(0, 12)),
      },
    ];
  })(),
  // A held JSON value's string whose key names a credential (the URL rule's names, the whole key) is held as itself,
  // nested or not: an OAuth client's secret, printed alone, is cut. Its other one-line strings (an id, its URLs) are no
  // secret and stay.
  ...(() => {
    const secret = ["made", "up", "client", "secret", "q8VxR2mT7kPz"].join("-");
    const clientId = "123456789012-madeupclientid.apps.googleusercontent.com";
    const client = JSON.stringify({
      installed: {
        client_id: clientId,
        project_id: "made-up-project",
        auth_uri: "https://accounts.google.com/o/oauth2/auth",
        token_uri: "https://oauth2.googleapis.com/token",
        client_secret: secret,
        redirect_uris: ["http://localhost"],
      },
    });
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const shown = `auth_uri: https://accounts.google.com/o/oauth2/auth\ntoken_uri: https://oauth2.googleapis.com/token\nclient_id: ${clientId}\n`;
    return [
      {
        name: "a held OAuth client JSON's client_secret, printed alone, is cut",
        text: `$ jq -r .installed.client_secret client.json\n${secret}\n`,
        values: [client],
        hides: [secret.slice(-12)],
        exact: all("$ jq -r .installed.client_secret client.json\n[redacted]\n"),
      },
      {
        name: "a held OAuth client JSON's auth_uri, token_uri and client_id, printed alone, show (control)",
        text: shown,
        values: [client],
        hides: [],
        exact: all(shown),
      },
    ];
  })(),
  // A held JSON value's string is held by its key's name, its separators dropped and lowered: one that names a secret,
  // a password, a token, a private value, a credential or an API key, or ends in "key" (an AWS secret access key, an STS
  // session token, a webhook's signing secret, a one-line private key), but none that names a public thing (an id, a
  // URI or URL, a type, an email, an endpoint, an expiry), a public key, or a token that is no secret (a page's, the
  // next page's, a token's type). A JWK's private members (d, p, q, dp, dq, qi, k) are held beside its "kty" only. Each printed alone
  // (`jq -r`) is cut, or shows.
  ...(() => {
    const made = (name) => ["made", "up", name, "R2mTq8Vx7kPz"].join("-");
    const held = {
      Credentials: { AccessKeyId: "MADEUPACCESSKEYID0001", SecretAccessKey: made("secret-access-key"), SessionToken: made("session-token"), Expiration: "2026-11-24T12:00:00Z" },
      aws_secret_access_key: made("aws-secret"),
      secret_key: made("secret-key"),
      signing_secret: made("signing"),
      private_key: made("ed25519-seed"),
      public_key: made("ed25519-public"),
      okp: { kty: "OKP", crv: "Ed25519", x: made("okp-public-x"), d: made("okp-d") },
      oct: { kty: "oct", k: made("oct-k") },
      rsa: { kty: "RSA", n: made("rsa-public-n"), e: "AQAB", d: made("rsa-d"), p: made("rsa-p"), q: made("rsa-q"), dp: made("rsa-dp"), dq: made("rsa-dq"), qi: made("rsa-qi") },
      client_id: "123456789012-madeupclientid.apps.googleusercontent.com",
      token_uri: "https://oauth2.googleapis.com/token",
      page_token: made("page-token"),
      next_token: made("next-token"),
      token_type: "urn:ietf:params:oauth:token-type:access_token",
      notes: { d: made("no-kty-d") },
    };
    const value = JSON.stringify(held);
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const at = (path) => path.split(".").reduce((node, key) => node[key], held);
    const cut = ["Credentials.SecretAccessKey", "Credentials.SessionToken", "aws_secret_access_key", "secret_key", "signing_secret", "private_key", "okp.d", "oct.k", "rsa.d", "rsa.p", "rsa.q", "rsa.dp", "rsa.dq", "rsa.qi"];
    const shown = ["Credentials.AccessKeyId", "client_id", "token_uri", "page_token", "next_token", "token_type", "public_key", "okp.x", "rsa.n", "notes.d"];
    return [
      ...cut.map((path) => ({
        name: `a held JSON value's ${path}, printed alone, is cut`,
        text: `$ jq -r .${path} held.json\n${at(path)}\n`,
        values: [value],
        hides: [at(path).slice(-12)],
        exact: all(`$ jq -r .${path} held.json\n[redacted]\n`),
      })),
      ...shown.map((path) => ({
        name: `a held JSON value's ${path}, printed alone, shows (control)`,
        text: `$ jq -r .${path} held.json\n${at(path)}\n`,
        values: [value],
        hides: [],
        exact: all(`$ jq -r .${path} held.json\n${at(path)}\n`),
      })),
    ];
  })(),
  // An array's items have no key: a one-line string in an array is not held by the key the array is under, only by
  // the line-break rule.
  ...(() => {
    const labels = ["made-up-label-one", "made-up-label-two"];
    const secret = ["made", "up", "client", "secret", "R2mT7kPzq8Vx"].join("-");
    const held = JSON.stringify({ secret: labels, client_secret: secret });
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const shown = `$ jq -r '.secret[]' held.json\n${labels.join("\n")}\n`;
    return [
      {
        name: "a held JSON value's one-line strings in an array under a credential key, printed alone, show (control)",
        text: shown,
        values: [held],
        hides: [],
        exact: all(shown),
      },
    ];
  })(),
  // A held value with line breaks written in JSON: escaped once ("\n"), it is cut in place where it stands; escaped
  // twice (JSON in a JSON string, "\\n"), or with its line breaks written "\r\n", it is found in the text decoded and
  // withholds the text. A PEM-like one is a private key block, cut in place from its BEGIN line to its END line however
  // its line breaks are escaped, so the view finds it inside that cut; a value of short lines and no armor is cut by no
  // shape, and withholds.
  ...(() => {
    const { lines, pem } = fakePem(6);
    const short = ["made-up-line-one", "made-up-line-two", "made-up-line-six"];
    const note = short.join("\n");
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    return [
      {
        name: "a held PEM-like value in JSON, escaped once, is cut in place where it stands (control)",
        text: JSON.stringify({ private_key: pem }),
        values: [pem],
        hides: lines.map((line) => line.slice(0, 12)),
        exact: all('{"private_key":"[redacted]"}'),
      },
      {
        name: "a held PEM-like value in JSON in a JSON string, its line breaks escaped twice, is cut in place as a private key block",
        text: JSON.stringify({ out: JSON.stringify({ private_key: pem }) }),
        values: [pem],
        hides: lines.map((line) => line.slice(0, 12)),
        exact: all(JSON.stringify({ out: JSON.stringify({ private_key: "[redacted]" }) })),
      },
      {
        name: "a held PEM-like value in JSON, its line breaks written as \\r\\n, is cut in place as a private key block",
        text: JSON.stringify({ private_key: pem.replaceAll("\n", "\r\n") }),
        values: [pem],
        hides: lines.map((line) => line.slice(0, 12)),
        exact: all('{"private_key":"[redacted]"}'),
      },
      {
        name: "a held value of short lines in JSON in a JSON string, its line breaks escaped twice, withholds the text",
        text: JSON.stringify({ out: JSON.stringify({ note }) }),
        values: [note],
        hides: short,
        exact: all("[redacted]"),
      },
      {
        name: "a held value of short lines in JSON, its line breaks written as \\r\\n, withholds the text",
        text: JSON.stringify({ note: note.replaceAll("\n", "\r\n") }),
        values: [note],
        hides: short,
        exact: all("[redacted]"),
      },
    ];
  })(),
  // A held value holding a backslash before a character an escape could start with ("n", "u" and four hex digits),
  // written by a JSON writer: its backslash escaped ("\", "\\"), the character after it as it stands. Read one level
  // deep, it is the held value; read two levels deep, the escaped backslash and the character after it are one escape,
  // and the value is gone. So the text is read both ways, and withheld.
  ...(() => {
    const B = String.fromCharCode(92);
    return [
      ["a backslash written \\u005c, then n", `held: abcd${B}u005cnefgh ok`, `abcd${B}nefgh`],
      ["a backslash written \\\\, then n, beside a \\u0041", `held: abcd${B}${B}nef${B}u0041gh ok`, `abcd${B}nefAgh`],
      ["a backslash written \\u005c, then u0041", `held: x-made-up${B}u005cu0041y ok`, `x-made-up${B}u0041y`],
    ].map(([what, text, value]) => ({
      name: `a held value holding a backslash, in JSON with ${what}, withholds the text`,
      text,
      values: [value],
      hides: ["abcd", "made-up"],
      exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"])),
    }));
  })(),
  // A character that renders as nothing (a default-ignorable code point: a zero-width space, a soft hyphen) between a
  // held value's characters hides it from no view: the views drop it, as they drop whitespace. A text that holds such
  // characters and no held value shows as it came.
  ...[["a zero-width space", ZWSP], ["a soft hyphen", SHY]].map(([what, mark]) => ({
    name: `a held value with ${what} between each of its characters withholds the text`,
    text: `v=${[...CUT_KEY].join(mark)} ok`,
    values: [CUT_KEY],
    hides: [[...CUT_KEY.slice(14, 22)].join(mark)],
    exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"])),
  })),
  // A held value that itself holds such a character is held without it too: the needles drop it, as the views do.
  {
    name: "a held value holding a zero-width space, printed without it, does not show",
    text: `the value: made-up-held-value-q8VxR2mT7kPz ok`,
    values: [`made-up-held-${ZWSP}value-q8VxR2mT7kPz`],
    hides: ["value-q8VxR2mT7kPz"],
  },
  (() => {
    const text = `co${SHY}op${SHY}er${SHY}a${SHY}tion, a${ZWSP}zero${ZWSP}width${ZWSP}join, and ${BOM}a byte order mark stay as they came`;
    return {
      name: "a text with characters that render as nothing and no held value shows as it came (control)",
      text,
      values: [CUT_KEY],
      hides: [],
      exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, text])),
    };
  })(),
  // A control character that is no whitespace (U+0000-0008, U+000E-001F, U+007F-009F: a NUL, an escape, a delete, a
  // C1 control) renders as nothing too: between a held value's halves it hides the value from no view, as it stands, in
  // a JSON string as JSON.stringify writes it (once, and twice: JSON in JSON), as JSON's \u escape in prose,
  // percent-encoded, as an HTML character reference, as Python's \x escape (in a single-quoted dict, in prose with no
  // quote), and between each of the value's characters. A text that holds such characters and no held value shows as it came, and so does one whose
  // control stands after a held value's head with no rest after it.
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    const hex = (code, width) => code.toString(16).padStart(width, "0");
    return [0x00, 0x01, 0x08, 0x0e, 0x1b, 0x1f, 0x7f, 0x85, 0x9f].flatMap((code) => {
      const control = String.fromCharCode(code);
      const at = `U+${hex(code, 4).toUpperCase()}`;
      return [
        [`${at} as it stands`, `x ${H}${control}${R} y`],
        [`${at} in a JSON string as JSON.stringify writes it`, JSON.stringify({ note: `see ${H}${control}${R} more` })],
        [`${at} in JSON written in a JSON string`, JSON.stringify({ out: JSON.stringify({ note: `see ${H}${control}${R} more` }) })],
        [`${at} as JSON's \\u escape in prose`, `x ${H}${B}u${hex(code, 4)}${R} y`],
        [`${at} percent-encoded`, `x ${H}${encodeURIComponent(control)}${R} y`],
        [`${at} as Python's \\x escape in a single-quoted dict`, `{'a': 'see ${H}${B}x${hex(code, 2)}${R} more'}`],
        [`${at} as Python's \\x escape in prose`, `x ${H}${B}x${hex(code, 2)}${R} y`],
        [`${at} between each of its characters`, `v=${[...H, ...R].join(control)} ok`],
        // A browser reads "&#0;" as U+FFFD, which shows, so it is no control (match.ts entityAt).
        ...(code > 0 ? [[`${at} as an HTML character reference`, `x ${H}&#x${code.toString(16)};${R} y`]] : []),
      ].map(([what, text]) => ({ name: `a held value split by a control character, ${what}, withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
    });
  })(),
  ...(() => {
    const [nul, soh, esc, us, del, nel] = [0x00, 0x01, 0x1b, 0x1f, 0x7f, 0x85].map((code) => String.fromCharCode(code));
    const [H] = P24;
    return [
      ["controls between words and no held value", `a${nul}b${soh}c ${esc}[0m d${us}e${del} f${nel}g end`],
      ["controls after a held value's head with no rest after them", `x ${H}${nul}${soh}zzzzzzzz y`],
      ["a control after a held value's head with no rest after it, in a JSON string", JSON.stringify({ note: `see ${H}${nul}zzzzzzzz more` })],
    ].map(([what, text]) => ({
      name: `a text with ${what} shows as it came (control)`,
      text,
      values: [P24.join("")],
      hides: [],
      exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, text])),
    }));
  })(),
  // A terminal sequence shows as nothing where a terminal or a log viewer renders it: a held value split by one reads
  // whole there, so it withholds the text, whether the sequence is a CSI (ESC "[", parameters, intermediates, a final
  // byte: a colour, a cursor move, a private mode), an OSC (ESC "]" to a BEL or ESC and a backslash: a title, a hyperlink), the
  // 8-bit CSI and OSC (U+009B, U+009D, to U+009C), or a two-character escape (ESC "7", ESC "(" "B"), as it stands, in a
  // JSON string (once, and twice), as JSON's \u escape in prose, as Python's \x escape (in a single-quoted dict, in
  // prose with no quote, in a JSON string), percent-encoded, as an HTML character reference, and before each of the
  // value's characters. So does a backspace that strikes a character out: the terminal shows what comes after it in its
  // place.
  ...(() => {
    const [H, R] = P24;
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    const E = "\u001b";
    return [
      ["a CSI colour reset as it stands", `x ${H}${E}[0m${R} y`],
      ["a CSI colour with parameters as it stands", `x ${H}${E}[1;38;5;196m${R} y`],
      ["a CSI private mode as it stands", `x ${H}${E}[?25l${R} y`],
      ["a CSI with an intermediate byte as it stands", `x ${H}${E}[2 q${R} y`],
      ["an OSC title ended by a BEL", `x ${H}${E}]0;build log \u0007${R} y`],
      ["an OSC hyperlink ended by ESC and a backslash", `x ${H}${E}]8;;https://example.test/a${E}\\${R} y`],
      ["an 8-bit CSI", `x ${H}\u009b31m${R} y`],
      ["an 8-bit OSC ended by U+009C", `x ${H}\u009d0;title\u009c${R} y`],
      ["a two-character escape", `x ${H}${E}7${R} y`],
      ["a character set designation", `x ${H}${E}(B${R} y`],
      ["a CSI colour in a JSON string", JSON.stringify({ note: `see ${H}${E}[31m${R} more` })],
      ["a CSI colour in JSON written in a JSON string", JSON.stringify({ out: JSON.stringify({ note: `see ${H}${E}[31m${R} more` }) })],
      ["a CSI colour as JSON's \\u escape in prose", `x ${H}\\u001b[0m${R} y`],
      ["a CSI colour as Python's \\x escape in a single-quoted dict", `{'a': 'see ${H}\\x1b[0m${R} more'}`],
      ["a CSI colour as Python's \\x escape in prose", `x ${H}\\x1b[31m${R} y`],
      ["a CSI colour as Python's \\x escape in a JSON string", JSON.stringify({ note: `see ${H}\\x1b[31m${R} more` })],
      ["a CSI colour percent-encoded", `x ${H}%1B%5B0m${R} y`],
      ["a CSI colour with its ESC as an HTML character reference", `x ${H}&#x1b;[0m${R} y`],
      ["a CSI colour before each of its characters", `v=${[...H, ...R].map((char, i) => `${E}[3${i % 8}m${char}`).join("")}${E}[0m ok`],
      ["a backspace striking out a character", `x ${H}Z\b${R} y`],
      ["two backspaces striking out two characters", `x ${H}__\b\b${R} y`],
    ].map(([what, text]) => ({ name: `a held value split by a terminal sequence, ${what}, withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
  })(),
  // A terminal ignores a NUL or a DEL inside a sequence and runs any other C0 control there (a backspace moves back)
  // without ending the sequence; CAN (U+0018) or SUB (U+001A) aborts it, and it shows as nothing. A control a view
  // drops, as it stands or as a view decodes it, takes no place on screen either: a backspace after it strikes out the
  // character before it. A held value split by any of these withholds the text.
  ...(() => {
    const [H, R] = P24;
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    const E = "\u001b";
    return [
      ["a NUL inside a CSI colour as it stands", `x ${H}${E}[0\u0000m${R} y`],
      ["a NUL inside a CSI colour in a JSON string", JSON.stringify({ note: `see ${H}${E}[0\u0000m${R} more` })],
      ["a NUL inside a CSI colour, percent-encoded", `x ${H}%1B%5B0%00m${R} y`],
      ["a NUL inside a CSI colour as Python's \\x escape in a single-quoted dict", `{'a': 'see ${H}\\x1b[0\\x00m${R} more'}`],
      ["a U+0001 inside a CSI colour", `x ${H}${E}[0\u0001m${R} y`],
      ["a DEL inside a CSI colour", `x ${H}${E}[0\u007fm${R} y`],
      ["a NUL inside an OSC title ended by a BEL", `x ${H}${E}]0;build\u0000 log\u0007${R} y`],
      ["a CSI aborted by a CAN", `x ${H}${E}[0\u0018${R} y`],
      ["a CSI aborted by a SUB", `x ${H}${E}[1;3\u001a${R} y`],
      ["a backspace inside a CSI, striking out the character before it", `x ${H}Z${E}[0\bm${R} y`],
      ["a backspace after a NUL, striking out the character before the NUL", `x ${H}Z\u0000\b${R} y`],
      ["a backspace after a zero-width space, striking out the character before it", `x ${H}Z\u200b\b${R} y`],
      // A character that shows as a blank or a box takes a cell, though the views drop it: two backspaces strike out it
      // and the character before it.
      ["two backspaces after a braille blank", `x ${H}Z\u2800\b\b${R} y`],
      ["two backspaces after a space", `x ${H}Z \b\b${R} y`],
      ["two backspaces after a no-break space", `x ${H}Z\u00a0\b\b${R} y`],
      ["two backspaces after a private use character", `x ${H}Z\ue000\b\b${R} y`],
      ["two backspaces after U+FFFE", `x ${H}Z\ufffe\b\b${R} y`],
      // A printable character past ASCII inside a CSI does not end it: the terminal ignores the rest to its final byte.
      ["a CSI colour with a character past ASCII inside", `x ${H}${E}[0\u00e9m${R} y`],
      ["a CSI colour with a braille blank inside", `x ${H}${E}[0\u2800m${R} y`],
    ].map(([what, text]) => ({ name: `a held value split by a terminal sequence, ${what}, withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
  })(),
  // Normalization reads past a terminal control as a reader does: a held value with a precomposed Hangul syllable, its
  // conjoining jamo split by a BEL (dropped, as any control is) or by a CSI colour (gone on screen), withholds the text.
  // A backspace strikes out a whole character: one past U+FFFF (a surrogate pair) goes with both halves. Jamo split by a
  // backspace read whole where it is dropped, as before terminal readings.
  ...(() => {
    const [H, R] = P24;
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    const syllable = `${H}가${R}`;
    return [
      { what: "conjoining jamo split by a BEL, the value precomposed", text: `x ${H}ᄀ\u0007ᅡ${R} y`, value: syllable },
      { what: "conjoining jamo split by a CSI colour, the value precomposed", text: `x ${H}ᄀ\u001b[0mᅡ${R} y`, value: syllable },
      { what: "a backspace striking out a character past U+FFFF", text: `x ${H}\u{10400}\b${R} y`, value: P24.join("") },
      { what: "two backspaces striking out a character past U+FFFF and the one before it", text: `x ${H}Z\u{10400}\b\b${R} y`, value: P24.join("") },
      // On screen the backspace strikes out the first jamo; with it dropped as a control, the jamo compose.
      { what: "conjoining jamo split by a backspace, the value precomposed", text: `x ${H}\u1100\b\u1161${R} y`, value: syllable },
    ].map(({ what, text, value }) => ({ name: `a held value read across a terminal control, ${what}, withholds the text`, text, values: [value], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
  })(),
  // Controls: coloured output with no held value shows as it came; a held value coloured whole is cut in place, its
  // colours kept; a backspace that strikes out a held value's own character leaves no held value on screen and shows as
  // it came; and a held value split by an ESC and a letter it would read as no sequence's (as the views read any lone
  // control) still withholds the text.
  ...(() => {
    const [H, R] = P24;
    const V = P24.join("");
    const E = "\u001b";
    const ls = `${E}[0m${E}[01;34mbin${E}[0m  ${E}[01;32mrun.sh${E}[0m  ${E}[01;31mdata.tar.gz${E}[0m \n`;
    const same = (text) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, text]));
    const pyLs = `${ls.replaceAll(E, "\\x1b")} and ${JSON.stringify({ out: ls.replaceAll(E, "\\x1b") })}`;
    const coloured = `${E}[31m${V}${E}[0m done`;
    const cut = `${E}[31m[redacted]${E}[0m done`;
    return [
      { name: "coloured output with no held value shows as it came (control)", text: ls, values: [V], hides: [], exact: same(ls) },
      { name: "output coloured by Python's \\x escapes with no held value shows as it came (control)", text: pyLs, values: [V], hides: [], exact: same(pyLs) },
      { name: "a held value coloured whole is cut in place, its colours kept (control)", text: coloured, values: [V], hides: [H.slice(0, 8), R.slice(0, 8)], exact: { redacted: cut, redactedAnswer: cut, redactSecrets: cut, runFile: cut } },
      { name: "a backspace striking out the last character of a held value's head, its rest after, shows as it came (control)", text: `x ${H}\b${R.slice(0, 4)}zzzz y`, values: [V], hides: [], exact: same(`x ${H}\b${R.slice(0, 4)}zzzz y`) },
      { name: "a held value split by an ESC and its rest's first letter withholds the text (control)", text: `x ${H}${E}${R} y`, values: [V], hides: [H.slice(0, 8), R.slice(0, 8)], exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"])) },
    ];
  })(),
  // More characters that show as a box, a blank or nothing: U+FFFE, the interlinear annotation characters
  // (U+FFF9-FFFB), the noncharacters U+FDD0-FDEF, private use (U+E000-F8FF), the braille blank (U+2800, which shows as
  // a space and is no whitespace), and a lone surrogate. Between a held value's halves each hides it from no view: as it
  // stands, in a JSON string as JSON.stringify writes it (a lone surrogate as its \u escape), as JSON's \u escape in
  // prose, percent-encoded and as an HTML character reference where it has those forms, and between each of the value's
  // characters, it withholds the text.
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    const hex4 = (code) => code.toString(16).padStart(4, "0");
    return [0xfffe, 0xfff9, 0xfffa, 0xfffb, 0xfdd0, 0xfdef, 0xe000, 0xf8ff, 0x2800, 0xd800, 0xdbff, 0xdc00, 0xdfff].flatMap((code) => {
      const char = String.fromCharCode(code);
      const at = `U+${hex4(code).toUpperCase()}`;
      const lone = code >= 0xd800 && code <= 0xdfff;
      return [
        [`${at} as it stands`, `x ${H}${char}${R} y`],
        [`${at} in a JSON string as JSON.stringify writes it`, JSON.stringify({ note: `see ${H}${char}${R} more` })],
        [`${at} as JSON's \\u escape in prose`, `x ${H}${B}u${hex4(code)}${R} y`],
        [`${at} between each of its characters`, `v=${[...H, ...R].join(char)} ok`],
        // A lone surrogate has no UTF-8 bytes, and a browser reads its reference as U+FFFD, which shows.
        ...(lone ? [] : [[`${at} percent-encoded`, `x ${H}${encodeURIComponent(char)}${R} y`], [`${at} as an HTML character reference`, `x ${H}&#x${hex4(code)};${R} y`]]),
      ].map(([what, text]) => ({ name: `a held value split by a character that shows as a box or a blank, ${what}, withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
    });
  })(),
  // Controls: a character past U+FFFF (two surrogates, as they stand or as two \u escapes) is no lone surrogate: a
  // held value holding one is cut in place whole, and a text of such characters, private use characters and braille
  // with no held value shows as it came.
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const V = `${H}\u{1F600}${R}`;
    const same = (text) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, text]));
    const plain = `x ${V} y`;
    const words = `see \u{1F600} and \uE000\uF8FF in \u2801\u2803\u2800\u2809 done`;
    return [
      { name: "a held value holding a character past U+FFFF is cut in place whole (control)", text: plain, values: [V], hides: [H.slice(0, 8), R.slice(0, 8)], exact: { redacted: "x [redacted] y", redactedAnswer: "x [redacted] y", redactSecrets: "x [redacted] y", runFile: "x [redacted] y" } },
      { name: "a held value holding a character past U+FFFF, written as two \\u escapes in prose, withholds the text (control)", text: `x ${H}${B}ud83d${B}ude00${R} y`, values: [V], hides: [H.slice(0, 8), R.slice(0, 8)], exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"])) },
      { name: "a text of characters past U+FFFF, private use characters and braille, with no held value, shows as it came (control)", text: words, values: [P24.join("")], hides: [], exact: same(words) },
    ];
  })(),
  // U+FFFF, a noncharacter, shows as a box at most, so a reader still reads a held value split by one: as it stands, in
  // a JSON string (JSON.stringify keeps it as it is; once, and twice: JSON in JSON), as JSON's \uffff escape in prose
  // and in a JSON string, percent-encoded (its UTF-8 bytes), as an HTML character reference, and between each of the
  // value's characters, it withholds the text. Only the separator a join puts between its passes separates (match.ts
  // SEPARATOR). A text with U+FFFF and no held value shows as it came; so does one with U+FFFF after a held value's head
  // and no rest; and a held value whole beside U+FFFF, or two finds with U+FFFF between them, in prose or in JSON
  // strings, is cut in place, the U+FFFF kept where it stood.
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const N = "\uffff";
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    return [
      ["as it stands", `x ${H}${N}${R} y`],
      ["in a JSON string as JSON.stringify writes it", JSON.stringify({ note: `see ${H}${N}${R} more` })],
      ["in JSON written in a JSON string", JSON.stringify({ out: JSON.stringify({ note: `see ${H}${N}${R} more` }) })],
      ["as JSON's \\u escape in prose", `x ${H}${B}uffff${R} y`],
      ["as JSON's \\u escape in a JSON string", `{"note":"see ${H}${B}uFFFF${R} more"}`],
      ["percent-encoded", `x ${H}%EF%BF%BF${R} y`],
      ["as an HTML character reference", `x ${H}&#xffff;${R} y`],
      ["as a decimal HTML character reference", `x ${H}&#65535;${R} y`],
      ["between each of its characters", `v=${[...H, ...R].join(N)} ok`],
      ["in one of a dict's values written in a JSON string", JSON.stringify({ args: `{'a': 'see ${H}${N}${R} more'}` })],
    ].map(([what, text]) => ({ name: `a held value split by U+FFFF, ${what}, withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
  })(),
  ...(() => {
    const [H] = P24;
    const N = "\uffff";
    return [
      ["U+FFFF between words and no held value", `a${N}b c${N}${N}d end`],
      ["U+FFFF after a held value's head with no rest after it", `x ${H}${N}zzzzzzzz y`],
      ["U+FFFF after a held value's head with no rest after it, in a JSON string", JSON.stringify({ note: `see ${H}${N}zzzzzzzz more` })],
    ].map(([what, text]) => ({
      name: `a text with ${what} shows as it came (control)`,
      text,
      values: [P24.join("")],
      hides: [],
      exact: Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, text])),
    }));
  })(),
  ...(() => {
    const V = P24.join("");
    const N = "\uffff";
    return [
      ["in prose", `see ${V}${N}${V} and a${N}b`, `see [redacted]${N}[redacted] and a${N}b`],
      ["in JSON strings", `{"a":"${V}${N}${V}","b":"${N}${V}"}`, `{"a":"[redacted]${N}[redacted]","b":"${N}[redacted]"}`],
    ].map(([what, text, out]) => ({
      name: `a held value whole beside U+FFFF, ${what}, is cut in place and the U+FFFF kept (control)`,
      text,
      values: [V],
      hides: [P24[0].slice(0, 8), P24[1].slice(0, 8)],
      exact: { redacted: out, redactedAnswer: out, redactSecrets: out, runFile: out },
    }));
  })(),
  // The #3626 review's escaped splits, each a named guard: a held value split by one of JSON's one-character escapes
  // written as its two characters ("\n", "\t", "\""), a held value written as JSON's \u escapes twice (JSON in JSON),
  // and one split by a zero-width space or a soft hyphen, as it is or escaped. Each withholds the text.
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const twice = [...P24.join("")].map((char) => `${B}${B}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    return [
      ["a held value split by JSON's \\n written as two characters", `token ${H}${B}n${R} end`],
      ["a held value split by JSON's \\t written as two characters", `token ${H}${B}t${R} end`],
      ["a held value split by JSON's \\\" written as two characters", `token ${H}${B}"${R} end`],
      ["a held value written as JSON's \\u escapes twice (\\\\u005a...)", `x ${twice} y`],
      ["a held value split by a zero-width space", `x ${H}${ZWSP}${R} y`],
      ["a held value split by a soft hyphen", `x ${H}${SHY}${R} y`],
      ["a held value split by an escaped zero-width space (\\u200b)", `x ${H}${B}u200b${R} y`],
      ["a held value split by an escaped soft hyphen (\\u00ad)", `x ${H}${B}u00ad${R} y`],
    ].map(([what, text]) => ({ name: `guard: ${what} withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
  })(),
  // A held value split across two strings of a JSON text (P1-B): each string read alone shows half, and the JSON's
  // punctuation between them is no whitespace any view drops. The join view reads the strings' contents joined (the
  // values, the property names, and both), so no split across them shows, whatever tool wrote the text. A held value
  // whole in one string is cut in place, and the JSON still parses (control).
  ...(() => {
    const [H, R] = P24;
    const all = (shown, but = []) => Object.fromEntries(Object.keys(ENTRIES).filter((name) => !but.includes(name)).map((name) => [name, shown]));
    const split = [
      ["two values of a non-web tool's result", JSON.stringify({ items: [{ title: `see ${H}`, snippet: `${R} more` }] })],
      ["the url and the reason of web_fetch's refused answer", JSON.stringify({ ok: false, url: `https://h.example/${H}`, refused: `${R} is not allowed` })],
      ["two arguments of a call", JSON.stringify({ command: `echo ${H}`, note: R })],
      ["a property name and its value", JSON.stringify({ [H]: R })],
      ["two property names", JSON.stringify({ [H]: "x", [R]: "y" })],
      ["an escaped quote inside one string", JSON.stringify({ note: `see ${H}"${R} more` })],
      ["two strings of JSON written in a JSON string", JSON.stringify({ out: JSON.stringify([H, R]) })],
      ["two values of JSON written in a JSON string, a property name between them", JSON.stringify({ out: JSON.stringify({ title: `see ${H}`, snippet: `${R} more` }) })],
      ["a string and the line after the JSON", `${JSON.stringify({ snippet: `the end ${H}` })}\n${R} after`],
    ];
    const edge = `${"w ".repeat(4090)}${JSON.stringify({ t: `see ${H}`, s: `${R} more` })}`;
    const whole = (title) => JSON.stringify({ items: [{ title, snippet: `${R} more` }] });
    // 1,000 objects, each value of 3 to 8 characters, with `note` in the 501st; and the entry points that read all of it
    // (a row's head and learning's print stop short).
    const many = (note) => JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ name: `item${i}`, kind: ["red", "blue", "green", "amber"][i % 4], tag: `t${(i * 7919).toString(36).padStart(3, "0")}`, ...(i === 500 ? { note } : {}) })));
    const three = (text) => ({ redactedCall: text, redactedAnswer: text, runFile: text });
    return [
      ...split.map(([what, text]) => ({ name: `a held value split across ${what} withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all("[redacted]") })),
      // The first piece of an answer ends inside the first string: the second piece alone reads its quotes the wrong way
      // round, and the pass over what the pieces show reads them joined. A row's head never reaches the JSON.
      { name: "a held value split across two strings at the edge of an answer's first piece withholds the text", text: edge, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all("[redacted]", ["redacted"]) },
      { name: "a held value whole in one string of a JSON text is cut in place, and the JSON still parses (control)", text: whole(`see ${P24.join("")}`), values: [P24.join("")], hides: [H], exact: all(whole("see [redacted]")) },
      // The join view reads 6,000 short strings joined (names and values, about 50 KB), past several pieces of an answer:
      // no run of them is a held value, so only the held value itself is cut, in place, and every other string shows as
      // it came (control).
      { name: "1,000 objects of short values beside a held value: only the held value is cut (control)", text: many(P24.join("")), values: [P24.join("")], hides: [H], exact: three(many("[redacted]")) },
      { name: "1,000 objects of short values, a held value in none: shown as they came (control)", text: many("plain note"), values: [P24.join("")], hides: [], exact: three(many("plain note")) },
    ];
  })(),
  // Two encodings mixed (P2-A): each view decoded one family, so a split by an encoded space in one family and an
  // escaped one in the other, or a head in one and a tail in the other, read whole in none. The decoders stack in one
  // view, so each withholds the text.
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const u = (text) => [...text].map((char) => `${B}u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const pct = (text) => [...text].map((char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`).join("");
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    return [
      ["a percent-encoded space and an escaped one (%20\\u0020)", `x ${H}%20${B}u0020${R} y`],
      ["a plus and an escaped space (+\\u0020)", `x ${H}+${B}u0020${R} y`],
      ["its head written as \\u escapes, its rest percent-encoded", `x ${u(H)}${pct(R)} y`],
    ].map(([what, text]) => ({ name: `two encodings: a held value split by ${what} withholds the text`, text, values: [P24.join("")], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all }));
  })(),
  // The #3626 review's texts with no false positive, each kept so: a held value cut in place next to "é" and "—", as they
  // are and as JSON's escapes; a Windows path with "\users" and then a "\u" escape (digits 1234) in it, with and without
  // a held value; a held value that itself holds a literal "\u" escape (digits 0041), as it is and JSON-escaped. Each is
  // cut in place, or shown as it came.
  ...(() => {
    const B = String.fromCharCode(92);
    const KEY = P24.join("");
    const literal = `${P24[0]}${B}u0041${P24[1]}`;
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const path = `dir C:${B}users${B}u1234${B}notes.txt`;
    return [
      ["a held value next to é and —", `see ${KEY}é— ok`, [KEY], "see [redacted]é— ok"],
      ["a held value next to escaped é and —", `{"note":"${KEY}${B}u00e9 ${B}u2014 end"}`, [KEY], `{"note":"[redacted]${B}u00e9 ${B}u2014 end"}`],
      ["a Windows path with \\users\\u1234 in it", path, [KEY], path],
      ["a held value in a Windows path with \\users\\u1234 in it", `dir C:${B}users${B}u1234${B}${KEY}.txt`, [KEY], `dir C:${B}users${B}u1234${B}[redacted].txt`],
      ["a held value holding a literal \\u0041", `see ${literal} ok`, [literal], "see [redacted] ok"],
      ["a held value holding a literal \\u0041, JSON-escaped", JSON.stringify({ v: literal }), [literal], `{"v":"[redacted]"}`],
    ].map(([what, text, values, shown]) => ({ name: `no false positive: ${what} is cut in place or shown as it came (control)`, text, values, hides: [P24[0]], exact: all(shown) }));
  })(),
  // Never less than the views of one family each: a view that decodes percent-encoding alone, or JSON's escapes alone
  // with an escaped quote read as a quote, reads a held value that has a family's text of its own (a literal "\n", a
  // literal "%41", a quote) as itself. The stacked views decode that text too, so each of these withheld at the base and
  // must still: a held value holding a literal "\n", split by a percent-encoded space; one holding a literal "%41" and a
  // "/", written by a JSON writer that escapes "/" (PHP's); one holding "é" and a quote, written by one that escapes
  // every non-ASCII character (Python's).
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const all = Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, "[redacted]"]));
    return [
      ["holding a literal \\n, split by a percent-encoded space", `${H}${B}n${R}`, `x ${H.slice(0, 8)}%20${H.slice(8)}${B}n${R} y`],
      ["holding a literal %41 and a /, its / escaped as \\/", `${H}%41/${R}`, `{"k":"${H}%41${B}/${R}"}`],
      ["holding é and a quote, written with é as a \\u escape", `${H}é"${R}`, `{"k": "${H}${B}u00e9${B}"${R}"}`],
      // A literal "\x41" of the value's own: Python's escapes read it as "A", so only the view that reads JSON's
      // escapes alone reads it as itself where another of the value's characters is written as a \u escape.
      ["holding a literal \\x41, in prose, is cut in place (control)", `${H}${B}x41${R}`, `x ${H}${B}x41${R} y`, "x [redacted] y"],
      ["holding a literal \\x41, a character after it written as a \\u escape in prose", `${H}${B}x41${R}`, `x ${H}${B}x41${B}u00${R.charCodeAt(0).toString(16)}${R.slice(1)} y`],
      ["holding a literal \\x41, a character before it written as a \\u escape in prose", `${H}${B}x41${R}`, `x ${B}u00${H.charCodeAt(0).toString(16)}${H.slice(1)}${B}x41${R} y`],
    ].map(([what, value, text, shown]) => ({ name: `one family's view: a held value ${what}${shown ? "" : " withholds the text"}`, text, values: [value], hides: [H.slice(0, 8), R.slice(0, 8)], exact: shown ? Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown])) : all }));
  })(),
  // A held value that starts inside a Python escape's tail and has another of its characters written as one of JSON's
  // escapes: the view of Python's escapes reads the escape whole and the value's first characters with it, so holds reads
  // each such escape's tail again, and the text after it, as JSON's escapes alone read them. Each withholds the text on
  // every entry point, as the control does, whose value stands after an escape that ends before it.
  ...(() => {
    const [H, R] = P24;
    const B = String.fromCharCode(92);
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const { u, spelled, prose, list } = TAILS;
    const hidden = (what, text, value) => ({ name: `an escape's tail: a held value that starts in it, ${what}, withholds the text`, text, values: [value], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all("[redacted]") });
    const control = (what, text, value) => ({ ...hidden(what, text, value), name: `an escape's tail: ${what}, withholds the text (control)` });
    const kept = (what, text, value) => ({ name: `an escape's tail: ${what}, shows as it came`, text, values: [value], hides: [], exact: all(text) });
    const joined = `hold-${R}`;
    const id = "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d";
    const hex = Buffer.from(H).toString("hex");
    const base64 = Buffer.from(joined).toString("base64");
    return [
      hidden("at its last digit", prose(1, spelled(1)), `1${R}`),
      hidden("at its first character after the backslash", prose(1, spelled(1)), `x41${R}`),
      control("a held value right after an escape that ends before it", `x ${H}${B}x041${spelled(1)} y`, `1${R}`),
      hidden("at its first digit", prose(1, spelled(1)), `41${R}`),
      control("a held value that starts right after the escape", prose(1, spelled(1)), R),
      // Two levels, and a string an apostrophe opens, in one string and in two put side by side.
      ...[`1${R}`, `41${R}`, `x41${R}`].flatMap((value, i) => [
        hidden(`at two levels (${i + 1})`, prose(2, spelled(2)), value),
        hidden(`in strings an apostrophe opens, inside a JSON string (${i + 1})`, list(`${H}${B}${B}x41`, spelled(2)), value),
      ]),
      control("a held value in a string an apostrophe opens", `{'a': '${H}${B}x41${spelled(1)}'}`, `1${R}`),
      control("a held value in a string an apostrophe opens, inside a JSON string", `{"a": "{'a': '${H}${B}${B}x41${spelled(2)}'}"}`, `1${R}`),
      // The other kind of escape: an apostrophe with a backslash before it.
      hidden("at the backslash of an escaped apostrophe", list(`${H}${B}${B}'${R.slice(0, 4)}`, spelled(2).slice(4)), `${B}'${R}`),
      control("a held value that starts at an escaped apostrophe", `x ${H}${B}'${spelled(1)} y`, `'${R}`),
      control("a held value that starts at an escaped apostrophe, at two levels", `x ${H}${B}${B}'${spelled(2)} y`, `'${R}`),
      // The needles of a held value other than itself.
      { ...hidden("written in hex", `x ${H}${B}x4${spelled(1, hex)} y`, H), hides: [H.slice(0, 8), hex.slice(1, 9)] },
      { ...hidden("written in base64", `x ${H}${B}x4${spelled(1, base64)} y`, joined), hides: [H.slice(0, 8), base64.slice(1, 9)] },
      { ...hidden("an identifier in capitals", `x ${H}${B}x4${spelled(1, id.toUpperCase())} y`, id), hides: [H.slice(0, 8), id.slice(1, 8).toUpperCase()] },
      { ...hidden("an identifier in capitals with no separators", `x ${H}${B}x4${spelled(1, id.replaceAll("-", "").toUpperCase())} y`, id), hides: [H.slice(0, 8), id.slice(1, 8).toUpperCase()] },
      // Several escapes in a row, of either family, before the value's start and across it.
      hidden("several escapes before it", prose(1, `${B}x42${B}x41${spelled(1)}`), `1${R}`),
      { ...hidden("each of its other characters an escape", prose(1, [...R].map((char) => u(char, 1)).join("")), `1${R}`), hides: [H.slice(0, 8), u(R[0], 1)] },
      control("a held value that runs through several escapes", prose(1, `${B}x42${B}x43${spelled(1)}`), `1${B}x42${B}x43${R}`),
      hidden("running through several escapes", list(`${H}${B}${B}x41${B}${B}x42`, `${B}${B}x43${spelled(2)}`), `1${B}x42${B}x43${R}`),
      // A held value that itself holds a quote, a backslash or a line break, inside it and as its last character.
      ...[["a quote", '"', `${B}${B}${B}"`], ["a backslash", B, B.repeat(4)], ["a line break", "\n", `${B}${B}n`]].flatMap(([what, char, written]) => [
        hidden(`${what} in it`, list(`${H}${B}${B}x41`, `${spelled(2)}${written}${H}`), `1${R}${char}${H}`),
        hidden(`${what} at its end`, list(`${H}${B}${B}x41`, `${spelled(2)}${written}`), `1${R}${char}`),
        control(`a held value with ${what} in it, in prose`, prose(1, `${spelled(1)}${written.slice(written.length / 2)}${H}`), `1${R}${char}${H}`),
      ]),
      hidden("a slash in it, escaped", prose(1, `${R}${B}/${H}`), `1${R}/${H}`),
      // The text's end.
      hidden("ending with the text", `x ${H}${B}x41${spelled(1)}`, `1${R}`),
      hidden("ending with the text in an escape", `x ${H}${B}x41${R.slice(0, -1)}${u(R.at(-1), 1)}`, `1${R}`),
      kept("a held value whose last escape is cut short by the text's end", `x ${H}${B}x41${R.slice(0, -1)}${u(R.at(-1), 1).slice(0, -1)}`, `1${R}`),
      ...["", "x", "x4"].map((tail) => kept(`an escape cut short after ${tail.length} characters by the text's end`, `x ${u(H[0], 1)}${H.slice(1)}${B}x41 ${B}${tail}`, `x41${R}`)),
      // No held value there, a part of one, and one that starts elsewhere.
      kept("escapes with no held value near", `x ${H}${B}x41${B}x42 ${u("e", 1)} ${B}' y`, `1${R}`),
      kept("only a part of a held value", prose(1, spelled(1).slice(0, 14)), `1${R}`),
      kept("only a part of a held value, at two levels", list(`${H}${B}${B}x41`, spelled(2).slice(0, 15)), `1${R}`),
      kept("a held value but its last character", prose(1, spelled(1).slice(0, -1)), `1${R}`),
      kept("a held value whose first character is another", prose(1, spelled(1)), `2${R}`),
      kept("a held value whose first character is another, at two levels", list(`${H}${B}${B}x41`, spelled(2)), `2${R}`),
      kept("a held value that starts one character later", prose(1, spelled(1)), `1${R.slice(1)}`),
      kept("a held value that starts one character later, at two levels", prose(2, spelled(2)), `1${R.slice(1)}`),
      { name: "an escape's tail: a held value that starts in it and is written as it is is cut in place (control)", text: prose(1, R), values: [`1${R}`], hides: [R.slice(0, 8)], exact: all(`x ${H}${B}x4[redacted] y`) },
    ];
  })(),
  // A held value that holds a "," or a ":", split there by JSON: a login written as a name and its value, two halves
  // written as an array's two strings. The join view drops the punctuation between strings, so it reads the held value
  // without it; a needle of the held value with its "," and ":" gone, read only in the join view, withholds each. A short
  // object beside it whose join is no such needle shows as it came, and the held value whole in one string, or in prose
  // beside a quote, is cut in place (controls).
  ...(() => {
    const [H, R] = P24;
    const LOGIN = login("alice", "s3cretpass");
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    return [
      { name: "a held value's own : split as a JSON name and its value withholds the text", text: JSON.stringify({ alice: "s3cretpass" }), values: [LOGIN], hides: ["s3cretpass"], exact: all("[redacted]") },
      { name: "a held value's own , split as two strings of a JSON array withholds the text", text: JSON.stringify([H, R]), values: [`${H},${R}`], hides: [H.slice(0, 8), R.slice(0, 8)], exact: all("[redacted]") },
      { name: "a short object beside a held value with a : whose join is not that value shows as it came (control)", text: JSON.stringify({ alice: "bob" }), values: [LOGIN], hides: [], exact: all(JSON.stringify({ alice: "bob" })) },
      { name: "a held value with a : whole in one JSON string is cut in place (control)", text: JSON.stringify({ note: LOGIN }), values: [LOGIN], hides: ["s3cretpass"], exact: all(JSON.stringify({ note: "[redacted]" })) },
      { name: "a held value with a : whole in prose beside a quote is cut in place (control)", text: `say "hi" ${LOGIN} ok`, values: [LOGIN], hides: ["s3cretpass"], exact: all('say "hi" [redacted] ok') },
    ];
  })(),
  // A held value that holds a "+" (base64, a key's body), printed split into string literals joined by "+" (code that
  // builds it: `"ab" + "cd+ef"`, a line each, single-quoted, over a Python line continuation). The join read the "+"
  // between the strings as text and its "+" views read the value's own "+" as a space, so no reading held the value: it
  // showed. The join's values now read the strings back to back without that operator, keeping the value's own "+", so
  // each withholds the text. The same splits of a value with no "+" withheld before, double-quoted, and still do;
  // single-quoted they showed too (the join that reads an apostrophe as a quote has no view with "+" as a space), and now
  // withhold. The operator standing where the value's own "+" is withheld before and still does; strings joined by "+"
  // that hold no held value show as they came (controls).
  ...(() => {
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    // A made-up body line of a key, 64 base64 characters with "+" at 31 and 55 and "/" at 22 and 41.
    const BODY = ["Zq8VbN3xLmT6pR2wYk9HsD", "/", "q7Xk2Lr9", "+", "fJ8mWb3Nc", "/", "hP4sYd6Gv1EzQ", "+", "uKa0Rw7H"].join("");
    assert.ok(BODY.length === 64 && BODY[31] === "+" && BODY[55] === "+" && BODY[22] === "/" && BODY[41] === "/", BODY);
    const SHORT = `${P24[0].slice(0, 6)}+${P24[1].slice(0, 6)}`;
    const chunks = (value, n) => value.match(new RegExp(`.{1,${n}}`, "g"));
    const at = (value, i) => [value.slice(0, i), value.slice(i)];
    const lit = (parts, q = '"') => parts.map((part) => `${q}${part}${q}`);
    // Each way of printing `value` split into literals: what it is, and the text. A key's body in chunks of 16, a short
    // value in chunks of 4.
    const splits = (value, n = value.length > 16 ? 16 : 4) => [
      [`in ${n}-character chunks, one a line`, ["const body =", ...lit(chunks(value, n)).map((part) => `  ${part} +`), '  "";'].join("\n")],
      [`in ${n}-character chunks on one line`, `const body = ${lit(chunks(value, n)).join(" + ")};`],
      [`in ${n}-character single-quoted chunks, one a line`, ["body = (", ...lit(chunks(value, n), "'").map((part) => `  ${part} +`), "  '')"].join("\n")],
      ...[...value].flatMap((char, i) => (char === "+" ? [i, i + 1] : [])).flatMap((i) => [
        [`in halves at ${i} on one line`, `const body = ${lit(at(value, i)).join(" + ")};`],
        [`in halves at ${i}, a line each`, `const body =\n  ${lit(at(value, i)).join(" +\n  ")};`],
        [`in single-quoted halves at ${i}`, `body = ${lit(at(value, i), "'").join(" + ")}`],
        [`in halves at ${i} with no spaces`, `x=${lit(at(value, i)).join("+")}`],
        [`in halves at ${i} over a Python line continuation`, `body = ${lit(at(value, i)).join(` + ${String.fromCharCode(92)}\n    `)}`],
      ]),
      ["in halves at its middle", `const body = ${lit(at(value, value.length >> 1)).join(" + ")};`],
      ["in single-quoted halves at its middle", `body = ${lit(at(value, value.length >> 1), "'").join(" + ")}`],
      // As a write call's arguments carry the code: in a JSON string, its quotes escaped.
      ["in halves at its middle, written in a JSON string", JSON.stringify({ path: "body.js", content: `const body = ${lit(at(value, value.length >> 1)).join(" + ")};\n` })],
      [`in ${n}-character chunks, one a line, written in a JSON string`, JSON.stringify({ path: "body.js", content: ["const body =", ...lit(chunks(value, n)).map((part) => `  ${part} +`), '  "";'].join("\n") })],
    ];
    const noPlus = (value) => value.replaceAll("+", "A");
    const before = (what) => (what.includes("single-quoted") ? "" : ", as before");
    return [
      ...[BODY, SHORT].flatMap((value) => splits(value).map(([what, text]) => ({
        name: `a held value with a "+" printed as string literals joined by "+" ${what} withholds the text (${value.length} characters)`,
        text, values: [value], hides: [value.slice(0, 6), value.slice(-6)], exact: all("[redacted]"),
      }))),
      ...[BODY, SHORT].flatMap((value) => splits(noPlus(value)).map(([what, text]) => ({
        name: `a held value with no "+" printed as string literals joined by "+" ${what} withholds the text${before(what)} (${value.length} characters)`,
        text, values: [noPlus(value)], hides: [value.slice(0, 6), value.slice(-6)], exact: all("[redacted]"),
      }))),
      // "+" and Python's line continuation with no space between them are one run, "+\\", an operator all the same: as
      // the code stands and written in a JSON string (Python accepts "+\\" before a line break, never "\\+").
      ...[BODY, SHORT, noPlus(BODY)].flatMap((value) => {
        const code = `body = ${lit(at(value, value.includes("+") ? value.indexOf("+") + 1 : 32)).join(`+${String.fromCharCode(92)}\n    `)}`;
        return [[code, "as the code stands"], [JSON.stringify({ path: "body.py", content: `${code}\n` }), "written in a JSON string"]].map(([text, how]) => ({
          name: `a held value ${value.includes("+") ? 'with a "+"' : 'with no "+"'} printed as Python literals joined by "+\\" and a line break, ${how}, withholds the text (${value.length} characters)`,
          text, values: [value], hides: [value.slice(0, 6), value.slice(-6)], exact: all("[redacted]"),
        }));
      }),
      // The operator kept: a held value's own "+" written as the operator between two literals in one JSON string, and its
      // rest in the next string, a property name between them. Withheld before the operator was read as one, and still.
      {
        name: 'a held value whose own "+" is the operator between two literals in one JSON string, its rest in the next string past a property name, withholds the text',
        text: JSON.stringify({ a: '"Zq8VbN3x" + "LmT6pR2w"', b: "Yk9HsD4f" }), values: ["Zq8VbN3x+LmT6pR2wYk9HsD4f"], hides: ["Zq8VbN3x", "Yk9HsD4f"], exact: all("[redacted]"),
      },
      // A held value with two "+", one the operator between two single-quoted literals and one inside the second, its
      // rest past a property name: withheld before the operator was read as one (the values read with the operator in
      // them), shown when the operator was left out but the "+" inside a string kept, withheld now that main's reading
      // of the values, with the operator, is read too.
      {
        name: 'a held value with two "+", one the operator between two single-quoted literals and one inside a literal, its rest past a property name, withholds the text',
        text: "{'a': 'Zq8VbN3x' + 'LmT6+pR2w', 'b': 'Yk9HsD4f'}", values: ["Zq8VbN3x+LmT6+pR2wYk9HsD4f"], hides: ["Zq8VbN3x", "Yk9HsD4f"], exact: all("[redacted]"),
      },
      // Accepted, as before: the values read with no "," match a held value with its "," dropped, so its two sides in two
      // strings withhold the text though the "," is not printed. A "+" is no such mark: only an operator printed between
      // the two is left out, so with none printed the text shows, as before.
      {
        name: `a held value's two sides around a "," in two strings of an array, the "," not printed, withholds the text (accepted)`,
        text: JSON.stringify(["Zq8VbN3xLmT6", "pR2wYk9HsD4f"]), values: ["Zq8VbN3xLmT6,pR2wYk9HsD4f"], hides: ["Zq8VbN3x"], exact: all("[redacted]"),
      },
      {
        name: `a held value's two sides around a "+" in two strings of an array, the "+" not printed, shows as it came, as before (control)`,
        text: JSON.stringify(["Zq8VbN3xLmT6", "pR2wYk9HsD4f"]), values: ["Zq8VbN3xLmT6+pR2wYk9HsD4f"], hides: [], exact: all(JSON.stringify(["Zq8VbN3xLmT6", "pR2wYk9HsD4f"])),
      },
      // Prose before single-quoted literals (P1-3): an apostrophe in "Here's" or "I've" opened a string, so the code's own
      // apostrophes were read the wrong way round and its literals never joined. An apostrophe with a letter or a digit
      // on both sides opens no string, and a string an apostrophe opened ends at a line break, as a literal of Python
      // or JavaScript does.
      ...[BODY, SHORT, noPlus(BODY)].flatMap((value) => {
        const [a, b] = at(value, value.includes("+") ? value.indexOf("+") + 1 : value.length >> 1);
        const code = `key = '${a}' + '${b}'`;
        return [
          ["after a line of prose with one apostrophe", `Here's the key in Python:\n${code}`],
          ["after prose with one apostrophe two lines up", `Here's the key.\nPaste it in:\n${code}`],
          ["after prose with one apostrophe on the same line", `Here's the key: ${code}`],
          ["after prose ending in a lone apostrophe", `The servers' key:\n${code}`],
          ["in a fenced answer between prose with apostrophes", `Here's how:\n\`\`\`python\n${code}\n\`\`\`\nThat's it.`],
          ["joined by a Python line continuation after prose with one apostrophe", `I've split it: key = '${a}' ${String.fromCharCode(92)}\n'${b}'`],
          ["joined by a Python line continuation after prose ending in a lone apostrophe", `The servers' key:\nkey = '${a}' ${String.fromCharCode(92)}\n    '${b}'`],
          ["after a comment with one apostrophe, written in a JSON string", JSON.stringify({ path: "a.py", content: `# Here's it\n${code}\n` })],
        ].map(([how, text]) => ({
          name: `a held value ${value.includes("+") ? 'with a "+"' : 'with no "+"'} printed as single-quoted literals ${how.startsWith("joined") ? how : `joined by "+" ${how}`} withholds the text (${value.length} characters)`,
          text, values: [value], hides: [value.slice(0, 6), value.slice(-6)], exact: all("[redacted]"),
        }));
      }),
      ...[
        ["prose with apostrophes around single-quoted literals that hold no held value", "Here's the URL, and it's short:\nurl = 'https://h.example/' + 'a+b' + '/c'\nThat's all, the servers' too."],
        ["a held value's halves in single-quoted literals on two lines with a word between them, after an apostrophe", `Here's a note:\nk = '${BODY.slice(0, 32)}' + note\n  + '${BODY.slice(32)}'`],
      ].map(([what, text]) => ({ name: `${what} shows as it came (control)`, text, values: [BODY], hides: [], exact: all(text) })),
      // A Python string prefix (r'...', b'...', f'...', rb'...', in any case) before an apostrophe: the letters before it
      // are the prefix, not a word of prose, so the apostrophe opens the string. Read as prose, the dict's later
      // apostrophes paired the wrong way round and its values were never read together: a held value split across two of
      // them showed, where it was withheld before the prose rule.
      ...["r", "R", "b", "B", "u", "U", "f", "F", "rb", "rB", "Rb", "RB", "br", "bR", "Br", "BR", "fr", "fR", "Fr", "FR", "rf", "rF", "Rf", "RF"].flatMap((prefix) => {
        const code = `{'a': ${prefix}'Zq8VbN3x', 'b': 'LmT6pR2w'}`;
        return [[code, "as the code stands"], [JSON.stringify({ path: "a.py", content: `d = ${code}\n` }), "written in a JSON string"]].map(([text, how]) => ({
          name: `a held value split across two single-quoted values of a dict, the first with the string prefix ${prefix}, ${how}, withholds the text, as before`,
          text, values: [P24[0]], hides: ["Zq8VbN3x", "LmT6pR2w"], exact: all("[redacted]"),
        }));
      }),
      // An apostrophe whose line ends before its string does: this reading ends the string there, main's read on to the
      // next apostrophe, so the two pair the code's quotes the other way round. Main's reading cut the value's literal at
      // its "," or ":" and read its two sides together; whatever main withheld, withheld still, with an operator on the
      // line too (main's reading then also reads the operator, in its own join).
      ...[
        ["after an assignment the line ends in", "x = '\nk = 'Zq8V,bN3xLmT6pR2w'"],
        ["after prose ending in a lone apostrophe", "the servers'\nk = 'Zq8V,bN3xLmT6pR2w'"],
        ["at its \":\", after an assignment the line ends in", "x = '\nk = 'Zq8V:bN3xLmT6pR2w'"],
        ["after an assignment the line ends in, with an operator on the line", "x = '\nk = 'Zq8V,bN3xLmT6pR2w' + 'a'"],
      ].map(([how, text]) => ({
        name: `a held value written with a "," or ":" inside a single-quoted literal ${how} withholds the text, as main did`,
        text, values: [P24[0]], hides: ["bN3xLmT6pR2w"], exact: all("[redacted]"),
      })),
      // Prose with an apostrophe before a dict whose first value has a string prefix: the prose's apostrophe opens nothing
      // and the prefix's opens its string, so the dict's values read together. Main read the prose's as opening a string
      // and showed the held value split across them; each prefix is needed here, as main's reading finds nothing.
      ...[
        ...["r", "R", "b", "B", "u", "U", "f", "F", "rb", "rB", "Rb", "RB", "br", "bR", "Br", "BR", "fr", "fR", "Fr", "FR", "rf", "rF", "Rf", "RF", "ur", "UR", "Ur", "uR"],
        ...["N", "E", "X", "L", "u8", "#13"],
      ].map((prefix) => ({
        name: `a held value split across two single-quoted values of a dict after prose with an apostrophe, the first with the prefix ${prefix}, withholds the text`,
        text: `Here's the key: {'a': ${prefix}'Zq8VbN3x', 'b': 'LmT6pR2w'}`, values: [P24[0]], hides: ["Zq8VbN3x", "LmT6pR2w"], exact: all("[redacted]"),
      })),
      // Every other prefix a language writes before a quote (Python 2's ur'...', SQL's N'...', E'...', X'...' and B'...',
      // C's L'x', u'x', U'x' and u8'x', Rust's b'x', Delphi's #13'...'): as the first of the values, in a call's
      // arguments, a list, a SQL row, and as a literal earlier on the line. Each withheld before the prose rule, and now.
      ...(() => {
        const [a, b] = ["Zq8VbN3x", "LmT6pR2w"];
        return [
          ...["ur", "UR", "Ur", "uR"].map((p) => [`the first of a dict's values with the string prefix ${p}`, `{'a': ${p}'${a}', 'b': '${b}'}`]),
          ["a Python 2 dict whose first key has the prefix u", `{u'a': '${a}', 'b': '${b}'}`],
          ["a bytes literal beside a str in a call's arguments", `print(b'${a}', '${b}')`],
          ["a bytes literal beside a str in a list", `[b'${a}', '${b}']`],
          ["an f-string beside a str in a call's arguments", `print(f'${a}', '${b}')`],
          ["an earlier prefixed argument, the value in later plain ones", `log(f'key', '${a}', '${b}')`],
          ["an earlier raw string on the same line", `p = r'abc'; d = {'a': '${a}', 'b': '${b}'}`],
          ...["N", "E"].map((p) => [`a SQL ${p}'...' string beside a plain one`, `SELECT ${p}'${a}', '${b}'`]),
          ...["X'00'", "N'x'", "B'0101'"].map((p) => [`a SQL ${p} in an earlier column`, `INSERT INTO t VALUES (${p}, '${a}', '${b}')`]),
          ...["L", "u", "U", "u8"].map((p) => [`a C ${p}'x' character literal earlier on the line`, `c = ${p}'x'; d = {'a': '${a}', 'b': '${b}'}`]),
          ["a Rust b'x' byte literal earlier on the line", `let c = b'x'; d = {'a': '${a}', 'b': '${b}'}`],
          ["a Delphi control character before a literal", `s := #13'${a}', '${b}';`],
        ].flatMap(([how, code]) => [[code, ""], [JSON.stringify({ path: "a.txt", content: `${code}\n` }), ", written in a JSON string"]].map(([text, where]) => ({
          name: `a held value split across two single-quoted literals, ${how}${where}, withholds the text, as before`,
          text, values: [P24[0]], hides: [a, b], exact: all("[redacted]"),
        })));
      })(),
      // A known gap, pinned both ways. A word that is exactly a string prefix before prose's apostrophe ("Plan B's",
      // "the r's", "item #13's") opens a string, as the prefix rule says, so on the same line the single-quoted literals
      // after it pair the wrong way round and a held value split across them shows. Main shows each of these too (its
      // reading opens every apostrophe); reading such an apostrophe as prose as well would read the join a third time,
      // past WORK. Follow-up: a prefix word before prose's apostrophe on the same line as joined literals. With a line
      // break after it the string ends there and the literals are withheld (main showed those), and so after "It's".
      ...(() => {
        const code = "key = 'Zq8VbN3x' + 'LmT6pR2w'";
        const words = [
          ...["B", "N", "E", "X", "L", "U", "R", "F"].map((p) => [p, `Plan ${p}'s`]),
          ...["u8", "r", "u", "b", "f", "br", "rb", "fr", "rf", "ur"].map((p) => [p, `the ${p}'s`]),
          ["#13", "item #13's"],
        ];
        const at = (lead) => [
          ["on the same line", `${lead} key: ${code}`, true],
          ["on the same line, written in a JSON string", JSON.stringify({ note: `${lead} key: ${code}` }), true],
          ["a line before", `${lead} key:\n${code}`, false],
        ];
        return [
          ...words.flatMap(([prefix, lead]) => at(lead).map(([how, text, shown]) => [`after the prefix word ${prefix} and prose's apostrophe ${how}`, text, shown])),
          ...at("It's").map(([how, text]) => [`after prose's apostrophe with no prefix word ${how}`, text, false]),
        ].map(([how, text, shown]) => ({
          name: shown
            ? `a held value split across single-quoted literals joined by "+" ${how} shows as it came, as main shows it (known gap)`
            : `a held value split across single-quoted literals joined by "+" ${how} withholds the text (main showed it)`,
          text, values: [P24[0]], hides: shown ? [] : ["Zq8VbN3x", "LmT6pR2w"], exact: all(shown ? text : "[redacted]"),
        }));
      })(),
      // The values read with each "+" as nothing (the join's values pass), and each needle holding a "+" read so too: a
      // held value's base64 across a property name, a key's line across one, a login with a ":" and a "+" across a
      // single-quoted dict's values, a value of 8 characters with a "+", and the same split where an operator stands.
      // Each withheld before the values read "+" as nothing, and now.
      ...(() => {
        const LOGIN = "pa55w0rd>Zq8VbN3xLmT";
        const b64 = Buffer.from(LOGIN).toString("base64");
        const PEM = [`-----BEGIN ${"PRIVATE KEY"}-----`, BODY, "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7", `-----END ${"PRIVATE KEY"}-----`].join("\n");
        return [
          ["a held value's base64 across a title and a snippet", `{"title":"${b64.slice(0, 14)}","snippet":"${b64.slice(14)}"}`, LOGIN],
          ["a key's base64 line across a title and a snippet", `{"title":"${BODY.slice(0, 20)}","snippet":"${BODY.slice(20)}"}`, PEM],
          ["a login with a \":\" and a \"+\" across a single-quoted dict's values", "{'t': 'user:Zq8+Vb', 's': 'N3xLmT'}", "user:Zq8+VbN3xLmT"],
          ["the same written in a JSON string", JSON.stringify({ path: "a.py", content: "d = {'t': 'user:Zq8+Vb', 's': 'N3xLmT'}\n" }), "user:Zq8+VbN3xLmT"],
          ["a value of 8 characters with a \"+\" across a single-quoted dict's values", "{'a': 'Zq8+Vb', 'b': 'N3'}", "Zq8+VbN3"],
          ["a value of 8 characters with a \"+\" across a JSON object's values", '{"a":"Zq8+Vb","b":"N3"}', "Zq8+VbN3"],
          ["a held value's base64 split where its \"+\" is, an operator there", `x = "${b64.slice(0, 11)}" + "${b64.slice(12)}"`, LOGIN],
          ["a login split where its \"+\" is, an operator there", "k = 'user:Zq8' + 'VbN3xLmT'", "user:Zq8+VbN3xLmT"],
        ].map(([how, text, value]) => ({ name: `${how} withholds the text, as before`, text, values: [value], hides: [], exact: all("[redacted]") }));
      })(),
      // Prose stays prose: a word before the apostrophe that is no prefix ("C'est", "l'eau", "I'm", "O'Brien", "qu'il",
      // "y'all", "o'clock"), and a word that is one ("Ur", "Plan B's"), whose string ends at the line break.
      ...[
        ["after French prose", "C'est l'eau:\n"],
        ['after "Ur\'" in prose', "Ur'a key:\n"],
        ['after "Plan B\'s" in prose', "Plan B's key:\n"],
        ...["I'm sure", "O'Brien's", "d'accord", "n'est-ce pas", "qu'il", "y'all", "at 5 o'clock"].map((words) => [`after "${words}" on the same line`, `${words}: `]),
      ].map(([how, before]) => ({
        name: `a held value printed as single-quoted literals joined by "+" ${how} withholds the text`,
        text: `${before}key = '${P24[0]}' + '${P24[1]}'`, values: [P24.join("")], hides: [P24[0], P24[1]], exact: all("[redacted]"),
      })),
      // Python's implicit join, no operator between the literals: read back to back before too.
      ...[BODY, SHORT].map((value) => ({
        name: `a held value with a "+" printed as Python literals joined by nothing but a line break withholds the text, as before (control, ${value.length} characters)`,
        text: `body = (\n    ${lit(at(value, value.indexOf("+") + 1)).join("\n    ")}\n)`, values: [value], hides: [value.slice(0, 6), value.slice(-6)], exact: all("[redacted]"),
      })),
      {
        name: 'the operator "+" standing where a held value\'s own "+" is, between two string literals, withholds the text, as before (control)',
        text: `const body = ${lit(SHORT.split("+")).join(" + ")};`, values: [SHORT], hides: [SHORT.slice(0, 6)], exact: all("[redacted]"),
      },
      ...[
        ['string literals joined by "+" that hold no held value', `const url = "https://h.example/" + "a+b" + '/c' + "+d";\nlet n = 1 + 2;`],
        ["a held value's halves in string literals with a word between them", `const body = ${lit(at(BODY, 32)).join(" + note + ")};`],
      ].map(([what, text]) => ({ name: `${what} shows as it came (control)`, text, values: [BODY], hides: [], exact: all(text) })),
    ];
  })(),
  // A combining mark (P2-B): NFKC composes a letter and the mark after it into one character, so a held value with a
  // mark after its first or last letter, written as it is, escaped or percent-encoded, lost that letter. The squeeze
  // decomposes and drops every combining mark, on the held value's side and the text's, so each withholds the text. A
  // precomposed letter (Ź) decomposes the same. A held value with an accent in it, written as it is, is cut in place
  // (control).
  ...(() => {
    const KEY = P24.join("");
    const B = String.fromCharCode(92);
    const MARK = String.fromCharCode(0x301);
    const rest = KEY.slice(1);
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const accented = `${P24[0]}${String.fromCharCode(0xe9)}${P24[1]}`;
    return [
      ...[
        ["its first letter escaped and an escaped mark after its last", `x ${B}u005a${rest}${B}u0301 y`],
        ["an escaped mark after its first letter", `x Z${B}u0301${rest} y`],
        ["its first letter and a mark after its last percent-encoded", `x %5A${rest}%CC%81 y`],
        ["a mark after its first letter, as it is", `x Z${MARK}${rest} y`],
        ["its first letter precomposed with a mark", `x ${String.fromCharCode(0x179)}${rest} y`],
      ].map(([what, text]) => ({ name: `combining mark: a held value with ${what} withholds the text`, text, values: [KEY], hides: [rest.slice(0, 8), KEY.slice(17, 25)], exact: all("[redacted]") })),
      { name: "combining mark: a held value with an accent in it, as it is, is cut in place (control)", text: `see ${accented} ok`, values: [accented], hides: [P24[0], P24[1]], exact: all("see [redacted] ok") },
    ];
  })(),
  // HTML's numeric character references (P3): a held value written as "&#NNN;" or "&#xHH;", every character or some, or
  // split by one that stands for a space, read as itself in no view. The views decode them, so each withholds the text.
  // A reference that stands for no character (zero, a surrogate, past U+10FFFF) is text, and a held value cut in place
  // next to a reference stays cut in place (controls).
  ...(() => {
    const [H, R] = P24;
    const KEY = P24.join("");
    const dec = (text) => [...text].map((char) => `&#${char.codePointAt(0)};`).join("");
    const hex = (text, upper = false) => [...text].map((char) => `&#${upper ? "X" : "x"}${char.codePointAt(0).toString(16)[upper ? "toUpperCase" : "toLowerCase"]()};`).join("");
    const all = (shown) => Object.fromEntries(Object.keys(ENTRIES).map((name) => [name, shown]));
    const none = "a &#0; b &#xD800; c &#1114112; d &#x110000; e &#; f &#x; g &#65 h";
    return [
      ...[
        ["written as decimal references", `x ${dec(KEY)} y`],
        ["written as hex references, in lower and upper case", `x ${hex(H)}${hex(R, true)} y`],
        ["split by a reference to a space", `x ${H}&#32;${R} y`],
        ["one character of it a reference", `x ${H}${hex(R.slice(0, 1))}${R.slice(1)} y`],
      ].map(([what, text]) => ({ name: `character reference: a held value ${what} withholds the text`, text, values: [KEY], hides: [H.slice(0, 8), R.slice(4, 12)], exact: all("[redacted]") })),
      { name: "character reference: references that stand for no character are text (control)", text: none, values: [KEY], hides: [], exact: all(none) },
      { name: "character reference: a held value next to a reference is cut in place (control)", text: `see ${KEY}&#233;&#x2014; ok`, values: [KEY], hides: [H], exact: all("see [redacted]&#233;&#x2014; ok") },
    ];
  })(),
  // Adversarial texts of the cut read's cap: each is read once, so each comes back as its shape says.
  { name: "adversarial: eyJ x n, no dot", text: fill("eyJ"), values: [CUT_KEY], hides: [], exact: { runFile: fill("eyJ") } },
  { name: "adversarial: eyJ- x n, no dot", text: fill("eyJ-"), values: [CUT_KEY], hides: [], exact: { runFile: fill("eyJ-") } },
  { name: "adversarial: a private key header then a long run", text: `-----BEGIN ${fill("A", SIZE - 11)}`, values: [CUT_KEY], hides: [], exact: { runFile: `-----BEGIN ${fill("A", SIZE - 11)}` } },
  { name: "adversarial: ://a: then a long run", text: `://a:${fill("a", SIZE - 5)}`, values: [CUT_KEY], hides: [], exact: { runFile: `://a:${fill("a", SIZE - 5)}` } },
  (() => {
    const pointer = `ctx/${"a".repeat(32)}`;
    return { name: "adversarial: a repeated hex digit against a folded needle", text: `x ${fill("A", SIZE - 4)} y`, values: [pointer], hides: ["AAAAAAAA"], exact: { runFile: "x [redacted] y" } };
  })(),
  (() => {
    const values = Array.from({ length: 100 }, (_, i) => `held-${String(i).padStart(3, "0")}-${"k".repeat(20)}`);
    const text = fill(`words between ${values[7]} and more words `);
    return { name: "adversarial: 100 held values against 256 KiB", text, values, hides: [values[7]] };
  })(),
];

for (const c of CASES) {
  test(`contract: ${c.name}`, { timeout: 120_000 }, (t) => {
    const outs = {};
    for (const name of c.entries ?? Object.keys(ENTRIES)) outs[name] = ENTRIES[name](c.text, c.values);
    // Where the entry points disagree: each distinct answer and the entry points that give it.
    const groups = new Map();
    for (const [name, out] of Object.entries(outs)) groups.set(out, [...(groups.get(out) ?? []), name]);
    t.diagnostic(groups.size === 1 ? "all entry points agree" : [...groups].map(([out, names]) => `${names.join(",")}: ${short(out)}`).join(" | "));
    const problems = [];
    for (const [name, out] of Object.entries(outs)) {
      for (const hidden of c.hides) if (out.includes(hidden)) problems.push(`${name} shows ${JSON.stringify(hidden)}: ${short(out.slice(Math.max(0, out.indexOf(hidden) - 30)))}`);
      if (c.exact?.[name] !== undefined && out !== c.exact[name]) problems.push(`${name} answers ${short(out)}, not ${short(c.exact[name])}`);
      if (c.check?.[name] && !c.check[name](out)) problems.push(`${name} answers ${short(out)}`);
    }
    assert.deepEqual(problems, []);
  });
}

test("an escape's tail: what comes out, put through again, comes out as it is", () => {
  const problems = [];
  for (const c of CASES.filter((one) => one.name.startsWith("an escape's tail"))) {
    for (const [name, entry] of Object.entries(ENTRIES)) {
      const once = entry(c.text, c.values);
      if (once !== c.exact[name]) problems.push(`${c.name}: ${name} answers ${short(once)}`);
      if (entry(once, c.values) !== once) problems.push(`${c.name}: ${name} answers ${short(entry(once, c.values))} the second time`);
    }
  }
  assert.deepEqual(problems, []);
});

// Every offset around an edge, not one: the escape, each of the value's characters and the escape in it lie across it
// in turn. `split`: a space in the value's text too, so that a piece's edge falls inside it.
const PIECE = 8192;
/** What a text read in pieces of at most `limit` characters, each ending after its last space, shows of a value held
 *  from `start` to `end`: the piece it is in withheld, or the whole text where a piece's edge splits it. No piece is read
 *  past `enough` characters of the text as it came, and what shows no more than that then ends in "...". */
const inPiecesOf = (text, start, end, limit, enough = text.length) => {
  const out = [];
  let from = 0;
  while (from < text.length && from <= enough) {
    const to = text.length - from <= limit ? text.length : text.lastIndexOf(" ", from + limit - 1) + 1;
    if (from < end && start < to) {
      if (start < from || end > to) return "[redacted]";
      out.push("[redacted]");
    } else out.push(text.slice(from, to));
    from = to;
  }
  const shown = out.join("");
  return from < text.length && shown.length <= enough ? `${shown}...` : shown;
};
for (const split of [false, true]) {
  const [H, R] = P24;
  const value = `1${R}`;
  const body = TAILS.spelled(1);
  const held = `${H}${BACKSLASH}x41${split ? `${body.slice(0, 5)} ${body.slice(5)}` : body}`;
  const textAt = (edge, offset, after) => {
    const before = `${fill("word ", edge + offset - 1)} `;
    // The value starts at the escape's last digit.
    return { text: `${before}${held}${after}`, start: before.length + H.length + 3, end: before.length + held.length };
  };
  const offsets = Array.from({ length: held.length + 21 }, (_, i) => i - held.length - 10);
  const what = split ? ", split by a space," : "";

  test(`an escape's tail: a held value${what} at every offset around a piece's edge is withheld`, () => {
    const problems = [];
    for (const offset of offsets) {
      const { text, start, end } = textAt(PIECE, offset, " words after it");
      const shown = inPiecesOf(text, start, end, PIECE);
      for (const name of ["redactedAnswer", "redactedCall"]) {
        const out = ENTRIES[name](text, [value]);
        if (out !== shown) problems.push(`${name} at ${offset}: ${short(out.slice(-60))}, not ${short(shown.slice(-60))}`);
        if (ENTRIES[name](out, [value]) !== out) problems.push(`${name} at ${offset}: not the same the second time`);
      }
      const whole = ENTRIES.runFile(text, [value]);
      if (whole !== "[redacted]") problems.push(`runFile at ${offset}: ${short(whole.slice(-60))}`);
    }
    assert.deepEqual(problems, []);
  });

  test(`an escape's tail: a held value${what} at every offset around a cut is withheld`, () => {
    const problems = [];
    for (const offset of offsets) {
      // A row's head: cut from a text read whole.
      const row = textAt(200, offset, " words after it");
      for (const name of ["redacted", "redactSecrets"]) {
        const out = ENTRIES[name](row.text, [value]);
        if (out !== "[redacted]") problems.push(`${name} at ${offset}: ${short(out)}`);
      }
      // A call's result, cut to what a reader is shown.
      const call = textAt(CALL_RESULT_CHARS, offset, fill(" words after it", PIECE));
      const shown = cut(inPiecesOf(call.text, call.start, call.end, PIECE, CALL_RESULT_CHARS), CALL_RESULT_CHARS);
      const out = ENTRIES.redactedCall(call.text, [value]);
      if (out !== shown) problems.push(`redactedCall at ${offset}: ${out.length} characters, ${short(out.slice(-60))}, not ${shown.length}, ${short(shown.slice(-60))}`);
    }
    assert.deepEqual(problems, []);
  });
}

test("an escape's tail: a text read in pieces that is withheld whole for the rest of it stays so", () => {
  const [H, R] = P24;
  const { u, spelled } = TAILS;
  const value = `1${R}`;
  const B = BACKSLASH;
  const text = (rest) => `${fill("word ", PIECE - 200)} ${H}${B}x41${spelled(1)} ${fill("word ", 300)} ${rest}`;
  const problems = [];
  // An escape further on that the text read as one stands for the whole of: withheld before this spelling was read too.
  for (const rest of [`${u("q", 2)} end`, `${B}${B}x21 end`, `${B}" end`]) {
    for (const name of ["redactedAnswer", "redactedCall"]) {
      const out = ENTRIES[name](text(rest), [value]);
      if (out !== "[redacted]") problems.push(`${name}, ${short(rest)}: ${short(out.slice(-60))}`);
    }
  }
  // Without one, only the piece that holds the value is withheld.
  const came = text("end");
  const shown = `[redacted]${came.slice(came.lastIndexOf(" ", PIECE - 1) + 1)}`;
  for (const name of ["redactedAnswer", "redactedCall"]) {
    const out = ENTRIES[name](came, [value]);
    if (out !== shown) problems.push(`${name}: ${short(out.slice(-60))}, not ${short(shown.slice(-60))}`);
  }
  assert.deepEqual(problems, []);
});

test("valueLeft: a held value only a view finds, wholly inside a cut in place, is not left; split by a cut's edge, it is", async () => {
  // New with valueLeft (redact/secrets.ts): imported where it is read, so the cases above still run on a build without it.
  const { valueLeft } = await import("../dist/redact/secrets.js");
  const address = `https://h.example/feed/me%40h.example/${P24.join("")}/basic.ics`;
  assert.equal(valueLeft(`see ${address} ok`, [address, decodeURIComponent(address)]), false);
  assert.equal(valueLeft(`cb?token=${P24[0]}\n${P24[1]} ok`, [P24.join("")]), true);
  assert.equal(valueLeft(`cb?token=${P24.join("")} ok`, [P24.join("")]), false);
});

// The work count reads every stage: a text no shape's prefix is in, read with forms and needles only, still counts.
test("the work count reads each stage: a form's search, a view and its decoders, the whole-text check", async () => {
  const { cutSpans, holds, scanned } = await import("../dist/redact/match.js");
  const none = { forms: [], hexes: [], folds: [], plain: [] };
  const count = (read) => {
    scanned.chars = 0;
    read();
    return scanned.chars;
  };
  const text = fill("abcdefg ", 64 * 1024);
  const escaped = fill(`abc${BACKSLASH}ndefg `, 64 * 1024);
  const problems = [];
  // A form searched for over the text it is not in passes the whole text.
  const forms = count(() => cutSpans(text, { ...none, forms: [DENSE] }, []));
  if (forms < text.length) problems.push(`a form's search: ${forms} for ${text.length}`);
  // The whole-text check builds the squeezed view (every character read) and searches it.
  const check = count(() => holds(text, { ...none, plain: [DENSE] }));
  if (check < 2 * text.length * (7 / 8)) problems.push(`the whole-text check: ${check} for ${text.length}`);
  // A text with JSON's escapes is read in the squeezed view and the JSON view: two views built, each searched.
  const json = count(() => holds(escaped, { ...none, plain: [DENSE] }, { cuts: [[0, 3]] }));
  if (json < 3 * escaped.length) problems.push(`the JSON view: ${json} for ${escaped.length}`);
  // Each find checked against the view's covered stretches visits some of them, searched forward from the find before:
  // F finds, each inside its own cut, against F covered stretches, visit a few each (the next stretch, the one after
  // it, and back); against one covered stretch, none after the first. The same text and finds otherwise, so the two
  // counts differ by those visits (and the cover's pass over F cuts, not one). A search from the first stretch at each
  // find would visit about log2(F) = 12 each, and more as the text grows.
  const finds = 4096;
  const separate = `${DENSE} x `.repeat(finds);
  const each = Array.from({ length: finds }, (_, i) => [11 * i, 11 * i + DENSE.length]);
  const apart = count(() => holds(separate, { ...none, plain: [DENSE] }, { cuts: each }));
  const together = count(() => holds(separate, { ...none, plain: [DENSE] }, { cuts: [[0, separate.length]] }));
  if (apart - together < 2 * finds || apart - together > 8 * finds) problems.push(`the finds checked against ${finds} covered stretches: ${apart - together} more than against one`);
  assert.deepEqual(problems, []);
});

// The adversarial texts, read by the shape scanners in work linear in their length: the characters the scanners visit,
// counted by match.ts, are at most a fixed multiple of the text's length, through both shape sets. The multiple, 128,
// covers each of the shapes' 30-odd prefixes sought once over the text and once over its cut, and each scanner's own
// reads; a scanner that read a run again at each place in it would pass it many times over at this size. The texts are
// read with no held value, so nothing but the shapes, the finds merged and the cut is counted: the views and the
// needles' searches are not read at all (holds returns before any view).
const ADVERSARIAL = [
  // A console-made API key's prefix (match.ts AGENTRUN_API_KEY): repeated; heading a run of lower case alone, which is
  // no key, and a run of capitals, which is one; before a space; and before runs of lower case that a space ends, one
  // character short of a key's length and past it, neither of them a key.
  fill("ar_key_"), `ar_key_${fill("a", SIZE - 7)}`, `ar_key_${fill("A", SIZE - 7)}`, fill("ar_key_ "), fill(`ar_key_${"a".repeat(42)} `), fill(`ar_key_${"a".repeat(60)} `),
  fill("eyJ"), fill("eyJ-"), `-----BEGIN ${fill("A", SIZE - 11)}`, `-----BEGIN ${fill("PRIVATE KEY ", SIZE - 11)}`, `://a:${fill("a", SIZE - 5)}`, fill("://a:"),
  fill("sk-"), fill("github_pat_"), fill("ghp_"), fill("xoxb-"), fill("whsec_"), fill("Bearer "), `Bearer ${fill("a", SIZE - 7)}`, fill("?token="),
  `?token=${fill("a", SIZE - 7)}`, fill(`${"a".repeat(1021)}eyJ`), fill("eyJaaaaaaaa."), `account ${fill("1 ", SIZE - 8)}`, fill("routing number "), fill("sort code "),
  `IBAN GB00${fill("A ", SIZE - 9)}`, fill("AKIA"), fill("AIza"), fill("-----BEGIN "), fill("a-sk-"), fill("Bearer a-Bearer "),
  // From secrets-linear.test.mjs's timed list, which this count replaces: a Slack app token's prefix, a JWT's first part
  // then "eyJ" with no dot, and "eyJ" first in each run of 1,024 that a space ends.
  fill("xapp-"), `eyJaaaaaaaa.${fill("eyJ", SIZE - 12)}`, fill(`${"a".repeat(1020)}eyJ `),
];

test("adversarial texts: the characters the shape scanners visit are at most a fixed multiple of the text's length", async (t) => {
  const { scanned } = await import("../dist/redact/match.js");
  const over = [];
  let most = 0;
  for (const text of ADVERSARIAL) {
    for (const redact of [redactSecrets, redactLearned]) {
      scanned.chars = 0;
      redact(text, [], Buffer.byteLength(text));
      most = Math.max(most, scanned.chars / text.length);
      if (scanned.chars > 128 * text.length) over.push(`${redact.name} ${short(text)}: ${scanned.chars} for ${text.length}`);
    }
  }
  t.diagnostic(`the most characters visited per character of a text: ${most.toFixed(1)}`);
  assert.deepEqual(over, []);
});

// The work count of the adversarial texts above (fixtures/redact-work.mjs) runs in parts, one test file each
// (redact-contract-work-<k>.test.mjs): together they read every text, each in exactly one part.
test("adversarial texts: the work count's parts read every text exactly once, each part file its own part", () => {
  const files = readdirSync(new URL(".", import.meta.url)).filter((file) => /^redact-contract-work-\d+\.test\.mjs$/.test(file));
  assert.deepEqual(files.sort(), Array.from({ length: WORK_PARTS }, (_, i) => `redact-contract-work-${i + 1}.test.mjs`).sort());
  for (const file of files) {
    const k = Number(file.match(/\d+/)[0]);
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.deepEqual([...text.matchAll(/adversarialWork\(t, (\d+)\)/g)].map((m) => Number(m[1])), [k], file);
    // The name written out is the part's own: scripts/ci-timings.mjs credits a test's time by the name its file declares.
    assert.deepEqual([...text.matchAll(/(?<![.\w$])test\(("(?:[^"\\\n]|\\.)*")/g)].map((m) => JSON.parse(m[1])), [workPartName(k)], file);
  }
  const count = adversarial(32 * 1024).length;
  const parts = Array.from({ length: WORK_PARTS }, (_, i) => Array.from({ length: count }, (_, at) => at).filter((at) => at % WORK_PARTS === i));
  assert.deepEqual(parts.flat().sort((a, b) => a - b), Array.from({ length: count }, (_, at) => at));
  assert.ok(parts.every((part) => part.length > 0));
});

// Malformed JSON nested as deep as the text, past a call's stop: every name opens another object or array, so the text
// holds names and no value, and two of the views the read past the stop walks show none of a piece of it. That read
// gives up there and the call's result is withheld whole; before the read counted what each view shows, it showed the
// first CALL_RESULT_CHARS. It fails closed whatever the read's budget (with none, a view still shows fewer characters
// than the read needs in a piece): withheld, not shown, pinned as it is now, so a change either way is seen.
test("malformed JSON nested as deep as the text, past a call's stop, is withheld whole: '{\"a\":' and '[{\"a\":[' at 128 KiB and 512 KiB", () => {
  const shown = [];
  for (const unit of ['{"a":', '[{"a":[']) for (const size of [128 * 1024, 512 * 1024]) {
    const out = ENTRIES.redactedCall(fill(unit, size), [CUT_KEY]);
    if (out !== "[redacted]") shown.push(`${unit} at ${size}: ${out.length} characters`);
  }
  assert.deepEqual(shown, []);
});

// A text of very many shape finds, read whole (no byte bound, as learning's compile reads a previous answer): its finds
// are gathered one by one, never as one call's arguments, so it is cut and never throws for its count of finds.
test("a text of very many shape finds read whole is cut, never thrown on: \"AKIA\" x 131072, no byte bound", () => {
  const text = "AKIA".repeat(131072);
  const problems = [];
  for (const redact of [redactSecrets, redactLearned]) {
    let out;
    try {
      out = redact(text, [CUT_KEY], Number.POSITIVE_INFINITY);
    } catch (error) {
      problems.push(`${redact.name} threw ${error?.name}: ${String(error?.message).slice(0, 80)}`);
      continue;
    }
    if (/AKIA[0-9A-Z]{16}/.test(String(out))) problems.push(`${redact.name} shows a key shape`);
  }
  assert.deepEqual(problems, []);
});
