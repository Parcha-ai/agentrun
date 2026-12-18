/** The device receives media only in the same metered, hashed upload as the program. */
export const VOICE = Buffer.from("board.voice.ulaw8");
export const FRAME = Buffer.from("board.frame.mono");

/** Walk section boundaries after WebAssembly.validate. A name in a data segment is ordinary guest data. */
export function hasMedia(bytes: Buffer, name: Buffer): boolean {
	let pos = 8;
	function uleb(): number {
		let value = 0, shift = 0;
		while (pos < bytes.length && shift < 35) {
			const b = bytes[pos++];
			value += (b & 127) * 2 ** shift;
			if (b < 128) break;
			shift += 7;
		}
		return value;
	}
	while (pos < bytes.length) {
		const id = bytes[pos++];
		const size = uleb();
		const end = pos + size;
		if (id === 0 && uleb() === name.length && bytes.subarray(pos, pos + name.length).equals(name)) return true;
		pos = end;
	}
	return false;
}

/** These sections are shorter than 16 KiB, so the payload length takes at most two bytes. */
export function mediaSection(name: Buffer, data: Buffer): Buffer {
	const size = 1 + name.length + data.length;
	const length = size < 128 ? [size] : [(size & 127) | 128, size >> 7];
	return Buffer.concat([Buffer.from([0, ...length, name.length]), name, data]);
}

/** Code Mode can generate pixels without a binary codec. Row zero first, leftmost pixel in bit 7. */
export function frameSection(bits: unknown): Buffer | undefined {
	if (typeof bits !== "string" || bits.length !== 128 * 64 || /[^01]/.test(bits)) return;
	const data = Buffer.alloc(bits.length / 8);
	for (let i = 0; i < data.length; i++) data[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2);
	return mediaSection(FRAME, data);
}
