// TLS on the runner API's hop, with no CA: the server serves a self-signed certificate the operator issues
// (AGENTRUN_RUNNER_TLS_KEY, AGENTRUN_RUNNER_TLS_CERT), and each runner pins the SHA-256 of that certificate's
// SubjectPublicKeyInfo (AGENTRUN_RUNNER_SERVER_PIN, base64), so the certificate can be issued again over the same key and
// nothing else answers for the server. The pin, not the chain, is the check: a runner refuses any other key before it
// sends a byte of its request.
import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { Agent, buildConnector } from "undici";
import { RunnerApiRefused } from "./auth.js";

/** The base64 SHA-256 of a certificate's SubjectPublicKeyInfo (DER): what a runner pins. */
export function spkiPinOf(cert: X509Certificate | string | Buffer): string {
  const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert);
  return createHash("sha256").update(x509.publicKey.export({ type: "spki", format: "der" })).digest("base64");
}

/** A pin as AGENTRUN_RUNNER_SERVER_PIN gives it: 32 bytes in base64. Refused in words otherwise. */
export function pinOf(value: string | undefined, name: string): string {
  const pin = (value ?? "").trim();
  if (pin === "") throw new RunnerApiRefused(`${name} is not set: give the base64 SHA-256 of the runner API certificate's SubjectPublicKeyInfo`);
  if (!/^[A-Za-z0-9+/]{43}=$/.test(pin) || Buffer.from(pin, "base64").length !== 32) throw new RunnerApiRefused(`${name} is not a base64 SHA-256 (44 characters ending in "="): give the pin of the runner API certificate's SubjectPublicKeyInfo`);
  return pin;
}

/** The server's key and certificate, checked to be one pair, and the certificate's pin, which its start line says so the
 *  operator can set it on the runners. Refused in words when either is missing or they do not match. */
export function serverTlsOf(key: string | undefined, cert: string | undefined, names: { key: string; cert: string }): { readonly key: string; readonly cert: string; readonly pin: string } {
  if (!key) throw new RunnerApiRefused(`${names.key} is not set: the runner API serves TLS only, with the private key of its self-signed certificate`);
  if (!cert) throw new RunnerApiRefused(`${names.cert} is not set: the runner API serves TLS only, with its self-signed certificate (PEM)`);
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(cert);
  } catch (error) {
    throw new RunnerApiRefused(`${names.cert} is not a PEM certificate: ${(error as Error).message}`);
  }
  let matches: boolean;
  try {
    matches = x509.checkPrivateKey(createPrivateKey(key));
  } catch (error) {
    throw new RunnerApiRefused(`${names.key} is not a PEM private key: ${(error as Error).message}`);
  }
  if (!matches) throw new RunnerApiRefused(`${names.key} is not the private key of the certificate ${names.cert} holds`);
  return { key, cert, pin: spkiPinOf(x509) };
}

/** A TLS connection whose peer's key is not the pinned one: the runner refuses the server it reached. */
export class PinMismatch extends Error {
  override readonly name = "PinMismatch";
}

/** An undici dispatcher whose every connection is checked against `pin` once its handshake is done, and closed unused
 *  when the server's key is any other. No CA decides: the chain is not verified, the key is. TLS sessions are never
 *  resumed, so every connection shows its certificate. */
export function pinnedAgent(pin: string, options: { readonly keepAliveTimeout?: number } = {}): Agent {
  const connect = buildConnector({ rejectUnauthorized: false, maxCachedSessions: 0 });
  return new Agent({
    ...(options.keepAliveTimeout !== undefined ? { keepAliveTimeout: options.keepAliveTimeout } : {}),
    connect: (opts, callback) => {
      connect(opts, (error, socket) => {
        if (error) return callback(error, null);
        const raw = (socket as TLSSocket).getPeerCertificate?.(false)?.raw;
        let seen: string | undefined;
        try {
          seen = raw ? spkiPinOf(raw) : undefined;
        } catch {
          seen = undefined;
        }
        if (seen !== pin) {
          socket!.destroy();
          return callback(new PinMismatch(`the runner API at ${opts.hostname}:${opts.port} presented a key whose pin is ${seen ?? "unreadable"}, not the pinned ${pin}: refusing to talk to it`), null);
        }
        callback(null, socket!);
      });
    },
  });
}
