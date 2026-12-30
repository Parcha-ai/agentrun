// A host that supplies a model login, for tests, in a process of its own (so the test's process, where the server and the
// runner live, never holds a token it sealed). It answers the launch hook's `model_login` asks, checking each one's
// Standard Webhooks signature, and seals the envelope with node:crypto alone, as the serve README specifies it ("A run's
// model login from its host"), not with AgentRun's own module, so it is a second implementation of the spec. Every token
// is made up.
//
// It prints `{"port": <n>}` on its first line, then one line per ask: `{"ask": <the ask's body>, "headers": {...},
// "verified": true|false, "answered": "<what it did>"}`, never a token. Its behavior is chosen by the ask's
// connection_id:
//   conn-ok        the first token (MARKER_A); after a refusal of it (refused_fingerprint), the second (MARKER_B)
//   conn-same      MARKER_A, even after a refusal of it
//   conn-again     a connection signed in again: MARKER_A at generation 5 and MARKER_B at any later one, each even after a
//                  refusal; once it was asked for a later generation, {"error": "generation_stale"} for an earlier
//   conn-cut       MARKER_A; after a refusal of it, the connection closed with no answer
//   conn-short     MARKER_A, which the worker holds for SHORT_MS alone (its expiry is that far past the worker's margin),
//                  then MARKER_B
//   conn-ends      as conn-short, then {"error": "connection_revoked"}
//   conn-revoked   {"error": "connection_revoked"}
//   conn-lost      MARKER_A for the first claim that asks, after a refusal of it too; "connection_revoked" for each later one
//   conn-old       422 {"code": "unknown_kind"}, as a host from before the kind answers
//   conn-expired   MARKER_A, already expired
//   conn-far       MARKER_A, for a day longer than 90
//   conn-quarter   MARKER_A, for a minute less than 90 days
//   conn-endless   MARKER_A, with no expires_at
//   conn-elsewhere MARKER_A sealed for another run
//   conn-otherkey  MARKER_A sealed to another worker key
//   conn-silent    500
//   conn-flood     422 with a body that never ends, until the asker closes it
// MARKER_A and MARKER_B are made here from MARKER_SEED (`not-a-secret-model-login-a-<seed>`, `-b-`), so the test's process
// can look for them in its own heap without ever having held them; HOOK_SECRET is the launch hook's secret.
import { createCipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const { MARKER_SEED, HOOK_SECRET } = process.env;
const MARKER_A = `not-a-secret-model-login-a-${MARKER_SEED}`;
const MARKER_B = `not-a-secret-model-login-b-${MARKER_SEED}`;
const SPKI = Buffer.from("302a300506032b656e032100", "hex");
const INFO = "agentrun model_login envelope v1";
const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);

function verified(headers, body) {
  const secret = Buffer.from(HOOK_SECRET.replace(/^whsec_/, ""), "base64");
  const want = createHmac("sha256", secret).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest();
  return String(headers["webhook-signature"] ?? "").split(" ").some((one) => {
    const given = Buffer.from(one.replace(/^v1,/, ""), "base64");
    return given.length === want.length && timingSafeEqual(given, want);
  });
}

function seal(token, binding) {
  const worker = Buffer.from(binding.worker_public_key, "base64url");
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const epk = publicKey.export({ format: "der", type: "spki" }).subarray(SPKI.length);
  const shared = diffieHellman({ privateKey, publicKey: createPublicKey({ key: Buffer.concat([SPKI, worker]), format: "der", type: "spki" }) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.concat([epk, worker]), Buffer.from(INFO), 32));
  const text = ["agentrun-model-login/1", ...["event_id", "run_id", "epoch", "turn", "provider", "connection_id", "generation", "worker_public_key", "expires_at"].map((name) => `${name}=${binding[name]}`)].join("\n");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(text, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final(), cipher.getAuthTag()]);
  return { v: 1, epk: epk.toString("base64url"), nonce: nonce.toString("base64url"), ciphertext: ciphertext.toString("base64url") };
}

const fingerprint = (token) => `sha256:${createHash("sha256").update(token, "utf8").digest("hex")}`;
/** The worker asks again once a token has a minute left (HOST_LOGIN_MARGIN_MS). */
const SHORT_MS = 3_000;
const short = () => new Date(Date.now() + 60_000 + SHORT_MS).toISOString();
/** The runs that have had their first token. */
const answered = new Set();
const DAY_MS = 86_400_000;
const later = () => new Date(Date.now() + 3_600_000).toISOString();

/** The epoch of the first claim conn-lost was asked by. */
let first;
/** The newest generation conn-again was asked for. */
let newest = 0;

const server = createServer((req, res) => {
  // No ask: a machine's own port watcher may GET every port that opens.
  if (req.method !== "POST") return void res.writeHead(404).end();
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const ask = JSON.parse(body);
    const ok = verified(req.headers, body);
    const send = (status, answer, answered) => {
      say({ ask, headers: { "user-agent": req.headers["user-agent"], "webhook-id": req.headers["webhook-id"] }, verified: ok, answered });
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
    };
    // A trigger's message to a run, a run's wake among them: taken, to be sent back by the test.
    if (ok && ask.kind === "message") return send(202, {}, "a firing, taken");
    if (!ok || ask.kind !== "model_login") return send(401, { code: "unsigned" }, "refused: unsigned or another kind");
    const answerWith = (token, over = {}, expires = later()) => {
      const binding = { ...ask, ...over, expires_at: expires };
      return send(200, { envelope: seal(token, binding), expires_at: expires }, `sealed ${token === MARKER_A ? "A" : "B"}`);
    };
    switch (ask.connection_id) {
      case "conn-ok":
        return answerWith(ask.refused_fingerprint === fingerprint(MARKER_A) ? MARKER_B : MARKER_A);
      case "conn-same":
        return answerWith(MARKER_A);
      case "conn-again":
        newest = Math.max(newest, ask.generation);
        return ask.generation < newest ? send(200, { error: "generation_stale" }, "stale") : answerWith(ask.generation > 5 ? MARKER_B : MARKER_A);
      case "conn-cut":
        if (!ask.refused_fingerprint) return answerWith(MARKER_A);
        say({ ask, headers: { "user-agent": req.headers["user-agent"], "webhook-id": req.headers["webhook-id"] }, verified: ok, answered: "cut" });
        return void req.socket.destroy();
      case "conn-short":
      case "conn-ends":
        if (!answered.has(ask.run_id)) {
          answered.add(ask.run_id);
          return answerWith(MARKER_A, {}, short());
        }
        return ask.connection_id === "conn-short" ? answerWith(MARKER_B) : send(200, { error: "connection_revoked" }, "error");
      case "conn-lost":
        first ??= ask.epoch;
        return ask.epoch === first ? answerWith(MARKER_A) : send(200, { error: "connection_revoked" }, "revoked");
      case "conn-revoked":
        return send(200, { error: "connection_revoked" }, "error");
      case "conn-old":
        return send(422, { code: "unknown_kind" }, "unknown_kind");
      case "conn-expired":
        return answerWith(MARKER_A, {}, new Date(Date.now() - 1_000).toISOString());
      case "conn-far":
        return answerWith(MARKER_A, {}, new Date(Date.now() + 91 * DAY_MS).toISOString());
      case "conn-quarter":
        return answerWith(MARKER_A, {}, new Date(Date.now() + 90 * DAY_MS - 60_000).toISOString());
      case "conn-endless":
        return send(200, { envelope: seal(MARKER_A, { ...ask, expires_at: "" }) }, "sealed A, no expiry");
      case "conn-elsewhere":
        return answerWith(MARKER_A, { run_id: `${ask.run_id}-other` });
      case "conn-otherkey":
        return answerWith(MARKER_A, { worker_public_key: generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).subarray(SPKI.length).toString("base64url") });
      case "conn-flood": {
        say({ ask, headers: { "user-agent": req.headers["user-agent"], "webhook-id": req.headers["webhook-id"] }, verified: ok, answered: "422 flood" });
        res.writeHead(422, { "content-type": "application/json" });
        res.write('{"code": "unknown_kind", "pad": "');
        const pad = "x".repeat(4096);
        const timer = setInterval(() => res.write(pad), 5);
        res.on("close", () => clearInterval(timer));
        return;
      }
      default:
        return send(500, {}, "500");
    }
  });
});
server.listen(0, "127.0.0.1", () => say({ port: server.address().port }));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
