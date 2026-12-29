// Tiny real audio files in the formats fal answers besides mp3, wav, ogg and m4a, made once with ffmpeg 6 from a 440 Hz
// lavfi sine (no metadata, bitexact) and kept as base64, since the tests must not need ffmpeg. The FLAC has ffmpeg's
// 8,192-byte padding block dropped, its STREAMINFO and frames as ffmpeg wrote them; ffmpeg decodes it with no error.
const b64 = (text) => new Uint8Array(Buffer.from(text.replace(/\s+/g, ""), "base64"));

export const AUDIO = {
  // 0.1 s, 8 kHz mono 16-bit FLAC: "fLaC", STREAMINFO, a Vorbis comment, frames.
  flac: b64(`
ZkxhQwAAACICQAJAAACAAAEGAfQA8AAAAyC7Ss5lglwyGmgp8Kh1ZznehAAADgYAAABmZm1wZWcAAAAA//gkCADKTAAABWsKMg3FD7YPzQ4F5jHOhuab
31pQj5A2f1AAEky4ssRihGE0uTEZEyLFomXLSosopUmEZciyUUllZNLKilCZLWTEYXCyWWTCaYRiolCYXi8mViyUVJZa1JQjCyVly1RaLFRaWpMXFFiY
RkmXFliMUIwmlyYjImRYtEy5aVFlFKkwjLkWSiksrJpZUUoTJayYjC4WSyyYTTCMVEoTC8XkysWSipLLWpKEYWSsuWqLRYqLS1Ji4osTCMky4ssRihGE
0uTEZEyLFomXLSosopUmEZciyUUllZNLKilCZLWTEYXCyWWTCaYRiolCYXi8mViyUVJZa1JQjCyVlywmBP/4ZAgB3+VG8YfwE/CB8sXlmeu+SEyv3MAD
CCQRRdnuMUgiCgWEOhzaygWCEEwT43mRiFhAoJIjTe6kEgiESuGQc9FBCIIktM49ZIgiEgmo80MjBJAkIUWhkNmIYiQQiCwmyMaOsKEIhJKOPfIkCwJC
K0bz6KEEgii7PcYpBI1Y
`),
  // 0.1 s of Opus at 6 kb/s in Ogg: "OggS", its first packet OpusHead.
  opus: b64(`
T2dnUwACAAAAAAAAAAAAAAAAAAAAAAIotXIBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAAAAAAABAAAASZW+VAEuT3B1c1RhZ3MGAAAA
ZmZtcGVnAQAAABQAAABlbmNvZGVyPUxhdmMgbGlib3B1c09nZ1MABPgTAAAAAAAAAAAAAAIAAADLQFXiBg0WEhEOEQiDbYLQHP3qSf4BP8AIpxpdipgu
X28Fy0oa7bfzyNYFTvpACKEvEORd+9xSfr3t2Qde0COACKFMwD3rcbAuXOZdc8XX9MAIoTjQdzKqXE+Sp24OuAgGOn5CN68Eql4TUMpfV6XY
`),
  // 0.25 s of AAC-LC at 8 kHz in ADTS frames: each frame starts with a 12-bit sync and layer 00.
  aac: b64(`
//FsQB7f/N4CAExhdmM2MC4zMS4xMDIAAjilUtNG7rP2j7fElXctEiRIkSSDatp2radq2nauM7Vxnatpnp2xTtisO1bTtXGdq4zlWU5VtOVbTYsTjsTl
WUhAhAhAhElGSjKoyqUyVpTXXK6u7cwN2KUCUDAwMDAxs3LLLLLLKblllllllNyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy8//FsQB0f/AEAnNk9FUS6
GUS7F2S+fb5//i/8/16441q5H/T9P/w/8/x5483qXWf9Pz/6f/P11xxfVak/9Pz/6f/f661xxpdJl0Yo8DLoxJxy6MUeGmZsMVzTTLmXM800yWaNll+Q
/XguwQOEownWc6KqjGNQaOiiOg3QOoUG6DdU9FFYUrZsi3tmzYR30i4RtEuL7J7COzZsivyJHBWXMs52I885znUpUalKnnnnnnVOqdU6p5551CdSlTzz
z7J1G+jfRRS/OpetKHY58bXYN8TuH4Kc6oebmnVPPzT83yVORIQdHy2KHP/xbEAQ//wBDp20vRVkfg/Dn8//h/5/jzrq+JJ/X/9t/n8edXxd3IPl8vls
2ZTnfaaWRFDDFzcYuYcREXyHyi4xcyuJEj5fL5fL5cdh4p6uKIi31PRqxNOldChVYXqUCkm0uvszgGs/YyGwufmTiGn8w4fsGn8w4fhpA/Lh+GkA/K34
V/IAOA==
`),
};
