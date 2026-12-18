// Audio is carried only in the final custom section of the same bounded Wasm upload.
const name = Buffer.from("board.voice.ulaw8");

/** Walk section boundaries after WebAssembly.validate. A name in a data segment is ordinary guest data. */
export function containsVoice(bytes: Buffer): boolean {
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

// G.711 mu-law: reduce to 14 bits, bias the magnitude, then complement the sign, segment and mantissa.
function ulaw(sample: number): number {
	const magnitude = Math.min(8158, Math.abs(sample >> 2)) + 33;
	const segment = 26 - Math.clz32(magnitude);
	return (sample < 0 ? 0x7f : 0xff) ^ ((segment << 4) | ((magnitude >> (segment + 1)) & 15));
}

// 31-tap Hamming-windowed half-band low pass before 2:1 decimation. Q15, unity DC gain.
// Center tap 1/2, even offsets zero. Repeat the edge samples to cover short and odd-length inputs.
const oddTaps = [10356, -3176, 1609, -878, 462, -221, 96, -56];

function encode(pcm: Buffer, rate: number): Buffer {
	const stride = rate / 8000;
	const frames = pcm.length / 2;
	const result = Buffer.alloc(Math.ceil(frames / stride));
	const at = (i: number) => pcm.readInt16LE(Math.max(0, Math.min(i, frames - 1)) * 2);
	for (let i = 0; i < frames; i += stride) {
		let sample = at(i);
		if (stride === 2) {
			let sum = sample * 16384;
			for (let k = 0; k < oddTaps.length; k++) {
				const offset = k * 2 + 1;
				sum += oddTaps[k] * (at(i - offset) + at(i + offset));
			}
			sample = Math.round(sum / 32768);
		}
		result[i / stride] = ulaw(sample);
	}
	return result;
}

/** Accept one complete RIFF/WAVE PCM stream. Never trim to fit either the audio or module budget. */
export function voiceSection(input: Uint8Array): Buffer | undefined {
	if (!(input instanceof Uint8Array) || input.byteLength < 44 || input.byteLength > 66_000) return;
	const wav = Buffer.from(input);
	if (wav.toString("latin1", 0, 4) !== "RIFF" || wav.readUInt32LE(4) !== wav.length - 8 || wav.toString("latin1", 8, 12) !== "WAVE") return;
	let rate: number | undefined;
	let pcm: Buffer | undefined;
	for (let pos = 12; pos < wav.length;) {
		if (pos + 8 > wav.length) return;
		const id = wav.toString("latin1", pos, pos + 4);
		const size = wav.readUInt32LE(pos + 4);
		const start = pos + 8, end = start + size;
		pos = end + (size & 1);
		if (pos > wav.length) return;
		if (id === "fmt ") {
			if (rate || (size !== 16 && !(size === 18 && wav.readUInt16LE(start + 16) === 0))) return;
			rate = wav.readUInt32LE(start + 4);
			if ((rate !== 8000 && rate !== 16000) || wav.readUInt16LE(start) !== 1 || wav.readUInt16LE(start + 2) !== 1
				|| wav.readUInt32LE(start + 8) !== rate * 2 || wav.readUInt16LE(start + 12) !== 2 || wav.readUInt16LE(start + 14) !== 16) return;
		} else if (id === "data") {
			if (!rate || pcm || !size || size % 2 || size > rate * 4) return;
			pcm = wav.subarray(start, end);
		}
	}
	if (!rate || !pcm) return;
	const audio = encode(pcm, rate);
	// The payload is at most 16018 bytes, so its canonical ULEB128 takes one or two bytes.
	const size = 1 + name.length + audio.length;
	const length = size < 128 ? [size] : [(size & 127) | 128, size >> 7];
	return Buffer.concat([Buffer.from([0, ...length, name.length]), name, audio]);
}
