import { readFileSync } from "node:fs";

const artifact = JSON.parse(readFileSync(new URL("../packages/serve/src/redact/shapes.json", import.meta.url), "utf8"));
if (artifact.version !== 1 || !Array.isArray(artifact.formats)) throw new Error("packages/serve/src/redact/shapes.json has an unsupported credential shape schema");

export const CREDENTIAL_FAMILIES = Object.freeze(artifact.formats);
const literal = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const credentialProbe = new RegExp(CREDENTIAL_FAMILIES.flatMap((row) => row.prefixes ?? []).map(literal).concat([
  "aws_secret_access_key",
  "api[_-]?key",
  "password",
  "access[_-]?token",
  "auth[_-]?token",
  "client[_-]?secret",
]).join("|"), "i");

export const couldHoldCredential = (text) => credentialProbe.test(text);

const classes = {
  "upper-digit": /[A-Z0-9]/,
  alnum: /[A-Za-z0-9]/,
  word: /[A-Za-z0-9_]/,
  part: /[A-Za-z0-9_.-]/,
  jwt: /[A-Za-z0-9_-]/,
  "alnum-dash": /[A-Za-z0-9-]/,
};
const bodies = {
  alnum: /[A-Za-z0-9]/,
  base64: /[A-Za-z0-9+/=]/,
  dotted: /[A-Za-z0-9_.-]/,
  signed: /[A-Za-z0-9_+\/=\-]/,
};

const runEnd = (text, from, pattern, limit = text.length) => {
  let end = from;
  while (end < limit && pattern.test(text[end])) end++;
  return end;
};

// A terminal's colour code, its ESC as it is or as JSON writes it.
const COLOUR_CODE = String.raw`(?:\x1b|\\u001[bB])\[[\d;]{0,40}[mK]`;
const afterColour = new RegExp(`${COLOUR_CODE}$`);

// A word starts after a JSON escape (`\n`, `\u001f`) or a colour code too, as redact/match.ts wordStart reads it.
const wordStart = (text, at, pattern) => {
  if (at === 0 || !pattern.test(text[at - 1])) return true;
  if (text[at - 2] === "\\") return "nrtbf".includes(text[at - 1]);
  if (afterColour.test(text.slice(Math.max(0, at - 48), at))) return true;
  const escaped = /^\\u([0-9a-f]{4})$/i.exec(text.slice(Math.max(0, at - 6), at));
  return escaped !== null && !pattern.test(String.fromCharCode(Number.parseInt(escaped[1], 16)));
};

const namedResult = (end, at, prefix, next = at + Math.max(1, prefix.length)) => ({ end, next });

function namedMatch(text, at, row, prefix) {
  if (row.id === "private-key-block") {
    const found = /^-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----/.exec(text.slice(at, at + 150));
    return namedResult(found ? at + found[0].length : -1, at, prefix);
  }
  if (row.id === "agentrun-api-key") {
    const from = at + prefix.length;
    const end = runEnd(text, from, classes.part);
    const body = text.slice(from, end);
    return namedResult(body.length >= 43 && /[A-Z0-9]/.test(body) ? end : -1, at, prefix);
  }
  if (row.id === "jwt") {
    const first = runEnd(text, at + 3, classes.jwt);
    if (first - (at + 3) < 8 || text[first] !== ".") return namedResult(-1, at, prefix, Math.max(at + 1, first - 2));
    if (text[first + 1] !== "e" || text[first + 2] !== "y" || text[first + 3] !== "J") return namedResult(-1, at, prefix, first + 1);
    const second = runEnd(text, first + 4, classes.jwt);
    if (second - (first + 4) < 8 || text[second] !== ".") return namedResult(-1, at, prefix, Math.max(at + 1, second - 2));
    const third = runEnd(text, second + 1, classes.jwt);
    const complete = third - (second + 1) >= 8;
    return namedResult(complete ? third : -1, at, prefix, complete ? first + 1 : Math.max(at + 1, third - 2));
  }
  if (row.id === "webhook-secret") {
    const found = /^whsec_[A-Za-z0-9+/]{24,}={0,2}/.exec(text.slice(at));
    return namedResult(found ? at + found[0].length : -1, at, prefix);
  }
  if (row.id === "url-password") {
    const found = /^:\/\/[^\s"'\x60<>/:@]+:[^\s"'\x60<>/@]+@/.exec(text.slice(at));
    return namedResult(found ? at + found[0].length : -1, at, prefix);
  }
  if (row.id === "bearer-token") {
    if (!wordStart(text, at, classes.word)) return namedResult(-1, at, prefix);
    const found = /^bearer\s{1,3}([A-Za-z0-9._~+\/-]{20,}={0,2})/i.exec(text.slice(at));
    return namedResult(found && /\d/.test(found[1]) ? at + found[0].length : -1, at, prefix);
  }
  if (row.id === "url-credential") {
    const found = /^[?&]([A-Za-z_-]{1,20})=([^&#"'\x60<>\\[\]]{16,})/.exec(text.slice(at));
    const names = new Set(["apikey", "api_key", "api-key", "accesstoken", "access_token", "access-token", "authtoken", "auth_token", "auth-token", "idtoken", "id_token", "id-token", "refreshtoken", "refresh_token", "refresh-token", "clientsecret", "client_secret", "client-secret", "x-amz-signature", "x-amz-security-token", "x-goog-signature", "token", "secret", "password", "passwd", "signature", "sig"]);
    return namedResult(found && names.has(found[1].toLowerCase()) ? at + found[0].length : -1, at, prefix);
  }
  return namedResult(-1, at, prefix);
}

function endAt(text, at, row, prefix) {
  if (row.scan === "fixed") {
    const from = at + prefix.length;
    return runEnd(text, from, classes[row.chars], from + row.count) === from + row.count ? from + row.count : -1;
  }
  if (row.scan === "run") {
    if (row.nonAlnumStart && !wordStart(text, at, classes.alnum)) return -1;
    const from = at + prefix.length;
    const end = runEnd(text, from, classes[row.chars]);
    return end - from >= row.min ? end : -1;
  }
  if (!wordStart(text, at, classes.alnum)) return -1;
  const from = at + prefix.length;
  const end = runEnd(text, from, row.body ? bodies[row.body] : classes.part, Math.min(text.length, from + row.look));
  const found = new RegExp(row.tail).exec(text.slice(from, end));
  if (!found) return -1;
  return row.extend ? runEnd(text, from + found[0].length, classes.part) : from + found[0].length;
}

// The same for a gate's own pattern that begins at a word's edge.
const afterEscapeToo = (pattern) => pattern.replace(/^\\b/, String.raw`(?:\b|(?<=\\[bfnrt])|(?<=\\u[0-9A-Fa-f]{4})|(?<=${COLOUR_CODE}))`);

export function credentialMatches(text, families = CREDENTIAL_FAMILIES, boundary) {
  const found = [];
  for (const row of families) {
    const release = boundary ? row.release?.[boundary] : undefined;
    if (boundary && (!release || release.off)) continue;
    if (release?.pattern) {
      const flags = release.flags.includes("g") ? release.flags : release.flags + "g";
      for (const match of text.matchAll(new RegExp(afterEscapeToo(release.pattern), flags))) found.push({ id: row.id, name: row.name, start: match.index, end: match.index + match[0].length });
      continue;
    }
    if (row.scan === "release") {
      const flags = row.flags.includes("g") ? row.flags : row.flags + "g";
      for (const match of text.matchAll(new RegExp(afterEscapeToo(row.pattern), flags))) found.push({ id: row.id, name: row.name, start: match.index, end: match.index + match[0].length });
      continue;
    }
    const hay = row.ci ? text.toLowerCase() : text;
    for (const literal of row.prefixes) {
      const prefix = row.ci ? literal.toLowerCase() : literal;
      let from = 0;
      for (;;) {
        const at = hay.indexOf(prefix, from);
        if (at < 0) break;
        const actual = text.slice(at, at + literal.length);
        const named = row.scan === "named" ? namedMatch(text, at, row, actual) : undefined;
        const end = named?.end ?? endAt(text, at, row, actual);
        if (end >= 0) found.push({ id: row.id, name: row.name, start: at, end });
        from = named?.next ?? at + Math.max(1, literal.length);
      }
    }
  }
  return found.sort((a, b) => a.start - b.start || a.end - b.end);
}

export const credentialFamilyIds = (text, families) => [...new Set(credentialMatches(text, families).map(({ id }) => id))];
