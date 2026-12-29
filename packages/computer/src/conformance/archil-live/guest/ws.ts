// Just enough of WebSocket (RFC 6455) for one side to echo short text to the other: the app in the sandbox has no
// packages, and the caller outside must send Archil's token header, which the platform's WebSocket has no way to say.
import { createHash, randomBytes } from "node:crypto";

export const acceptOf = (key: string): string => createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");

/** One whole text frame, under 64 KiB. A client masks what it sends, a server does not. */
export function textFrame(text: string, masked: boolean): Buffer {
	const body = Buffer.from(text, "utf8");
	if (body.length > 0xffff) throw new Error("a frame here is under 64 KiB");
	const long = body.length > 125;
	const head = Buffer.alloc(long ? 4 : 2);
	head[0] = 0x81;
	head[1] = (masked ? 0x80 : 0) | (long ? 126 : body.length);
	if (long) head.writeUInt16BE(body.length, 2);
	if (!masked) return Buffer.concat([head, body]);
	const mask = randomBytes(4);
	for (let i = 0; i < body.length; i++) body[i] = (body[i] as number) ^ (mask[i % 4] as number);
	return Buffer.concat([head, mask, body]);
}

/** Reads text frames out of a socket's bytes, however they are cut. Frames of other kinds are passed over. */
export class FrameReader {
	#held = Buffer.alloc(0);
	push(chunk: Uint8Array): string[] {
		this.#held = Buffer.concat([this.#held, chunk]);
		const texts: string[] = [];
		for (;;) {
			const held = this.#held;
			if (held.length < 2) return texts;
			const masked = ((held[1] as number) & 0x80) !== 0;
			let size = (held[1] as number) & 0x7f;
			let at = 2;
			if (size === 126) {
				if (held.length < 4) return texts;
				size = held.readUInt16BE(2);
				at = 4;
			} else if (size === 127) throw new Error("a frame here is under 64 KiB");
			const mask = masked ? held.subarray(at, at + 4) : undefined;
			if (masked) at += 4;
			if (held.length < at + size) return texts;
			const body = Buffer.from(held.subarray(at, at + size));
			if (mask !== undefined) for (let i = 0; i < body.length; i++) body[i] = (body[i] as number) ^ (mask[i % 4] as number);
			if (((held[0] as number) & 0x0f) === 1) texts.push(body.toString("utf8"));
			this.#held = held.subarray(at + size);
		}
	}
}
