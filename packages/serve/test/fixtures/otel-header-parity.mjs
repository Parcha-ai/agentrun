// Fingerprints cover the exact bytes and order of the old reader's outputs.
// Capture from the baseline with node test/fixtures/otel-header-parity.mjs.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { otlpEndpointValues, otlpHeaderCut, otlpHeaderValues } from "../../dist/secrets.js";

const relayWithUser = (userinfo) => `https://${userinfo}@relay.invalid`;
const headerQuery = "token=dummy;session=example&region=west";

const examples = [
  "",
  "ordinary words",
  "https://first@second@relay.invalid",
  relayWithUser("user:pa;ss&name=value"),
  relayWithUser("user:pa%3Bss"),
  "'https://named@relay.invalid' other=extra@relay.invalid",
  '"https://named@relay.invalid" other=extra@relay.invalid',
  "https://relay.invalid?#section",
  "https://relay.invalid#section?token=dummy-value",
  "https://relay.invalid?token=",
  `https://relay.invalid?${headerQuery}`,
  'https://relay.invalid/?trace=https://nested.invalid?api_key=example#end',
  "https://relay.invalid https://relay.invalid //named@relay.invalid",
  String.raw`https:\/\/relay.invalid\/?token=dummy+value`,
  "https://" + "a@".repeat(7_999) + "a@relay.invalid",
  "a://".repeat(4_000),
  "a://h?token=a;b&".repeat(1_000),
];

function sample(next) {
  const parts = [
    "https://", "sentry+https://", "//", "a://h", "relay.invalid", "user", "token=example",
    "api_key=", "region=west", "a@b@", "?", "#", "@", ":", "'", '"', " ", "=", "&", ";",
    "%40", "%3B", "%26", "%2C", "%3F", String.raw`\/\/`, "https://a.invalid?token=sample",
    "https://b.invalid#before?key=example", "https://h.invalid?#", "https://h.invalid",
  ];
  return Array.from({ length: 2 + next(24) }, () => parts[next(parts.length)]).join("");
}

function fingerprint(values) {
  const hash = createHash("sha256");
  for (const [index, value] of values.entries()) {
    const name = index % 2 ? "X-Upstream" : "X-Scope-OrgID";
    const env = {
      OTEL_EXPORTER_OTLP_HEADERS: `${name}=${value}`,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `https://relay.invalid/${value}`,
    };
    const line = `[redacted] event: ${value} ${value}; done`;
    const outputs = [otlpHeaderValues(env, true), otlpHeaderValues(env, false), otlpEndpointValues(env), otlpHeaderCut(env)(line)];
    hash.update(JSON.stringify([value, outputs])).update("\n");
  }
  return hash.digest("hex");
}

export function fingerprints() {
  let state = 0x56321;
  const next = (size) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % size;
  };
  return {
    examples: fingerprint(examples),
    generated: Array.from({ length: 40 }, () => fingerprint(Array.from({ length: 256 }, () => sample(next)))),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(fingerprints(), null, 2) + "\n");
}
