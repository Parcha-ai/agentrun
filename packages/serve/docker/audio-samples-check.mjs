// Executed in the final image, with its own static reader. The fixtures are two seconds
// of locally generated silence. Keep the compressed input here so the image needs no encoder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";

const binary = process.argv[2] ?? "/usr/local/bin/agentrun-audio-samples";
function run(input, args = []) {
  const answer = spawnSync(binary, args, { input, env: {}, timeout: 8000, maxBuffer: 512, killSignal: "SIGKILL" });
  assert.ifError(answer.error);
  assert.equal(answer.signal, null);
  assert.equal(answer.status, 0, answer.stderr.toString());
  return answer.stdout.toString();
}
const formats = run("", ["--formats"]);
assert.equal(formats, "demuxer=mov decoder=aac protocols=none encoders=none muxers=none\n");
process.stdout.write(formats);

// ffmpeg -f lavfi -i anullsrc=r=16000:cl=mono -t 2 [-movflags +faststart] file.m4a
// For HE-AAC use 48 kHz stereo PCM silence, then fdkaac -p 5 (or 29) -b 32000.
const fixture = (data) => gunzipSync(Buffer.from(data, "base64"));
const front = fixture("H4sIAAAAAAACA8VSvU4CQRCePUAo1FBgNOZMjgRKCKChNNBZaGW0MDYHewfILne5XUi0ETtLSxsfgPgalhY+gZ2Jb4GzC8gCiYkVk53M7+7MNzsAYPvyNjw7qjsAFijZEQFHrgDE7nkQDACA8UGbwgLFvgGSH0BAnTmRxaxluwZ/koVnJCO3i/q17OqasdXXsK7hI/+vm/OoFChtjwk5v6HejU/vWllOOy4qDqfL2I+HAA9w8aaNQpuyaBYRQb9nZp6jTU/cHmWeyiHvvNPzUUkLvvBojk78No0834Cw2Y+YM9HJk5ANhvqNkIIaOVc8PHJXYBNIz1pFqnqCCv1tw+Ewj8E4yt3ajs7cekS49QR6EpnU5RdsoEYsBV1IPabp14CjxwO/n25jJ02jsuLsVD5j7M5AqPyqXHzNnBGyGcx7jr2i3BetkKqmo4CxKVYyHmuEjVYI84iJsNGn0tXz9+Rs/llzGXCBIjcMmbkQhc5k4/IjGag2DqirL+t5nroDv1oqlqvFcqmEdsqPPA/lC8esT0vFmxg/LGO8Alaptk32nOQ6+QdahklbQAQAAA==");
const tail = fixture("H4sIAAAAAAACA8VUsU4CQRCdPUAo1FBgNAaTI4FOCCihNNBZaGW0MDYLewfILne5XUi0ETtLSxs/gP+wtPAL7Ez8C5w9DlkgMbFispOZ2ZnbmTc7twCQddWdf15t2AAWaNmVnkA+AoCUGzgOylfBqPq04IwOW7Vy6bhSqpSPwCrXt8menVwnA8QehOcNsUguhh0GCxT7Bkh+AAG95kQWo5btOvxJFq6xCmgP9RvVC3PGVk/DvMYe+X/evMOURJl1uFTzL/S58ehbKydYl6JiC7aM/WQE8AiXb6FR7DAezDzSG/TNyAu02SntM+7oGPIuun0XlbQUC4fm2XQ/ywLHNSBsDgJuT3XyLFWTo34rlWRGzLXwq3QFNoH0rFSkmiOZDK9tNBoV0BlHuVvfCSO3nhBuI4E7iUzq6gs2UCOWhi5V2KboasAO2wO/l57FSlpGZs25SL6g795AqPd1uviaOSNVyzNqPkTel22faSPwOI+wkskkRNhs+zD3mAibA6Zo2H9HzfqfM4cBByigvs/NgSh2pxNXGCtPl3GAfz+dXRy+AS6+AZUavgHlH0lc5hxABAAA");
const sbr = fixture("H4sIAAAAAAACA+1aT4vTQBR/qdsq2C4Vu+pBIYEVPOzWbjesi17WiiLCQvHfQdxD2klpbKYJmemColBEv4PgJ1DxIh53QcTDfgYRD4J4UtZPoG+StE2tCrqXLPseCfPLm5m838y8XwaGAIDeknf9VfO8Dmiq5L5ZdYTHIbIDrcC2AYw1zixpHLoIpbp26etHMMLa6Txo/cJ2o/Q6XbYxYLppFBXPQh7v7U9pozlG9aXhx3OedqabRj3k+WZXTer3TBqZ/mFW35ZoUvduqqac6fDzX4g+/w9LlKqkf9I/7f+UqqR/2qpI/5SqpH9KVdI/per/b1XpPVQj/ZP+Sf+0/5P+96b+6fyP9E/6p/2f9n/SP53/7ZQqwNQV7nnrSNLl622m2H65bLbVDbCG6bAFoIXXyMYeJp9X4K+WweupDKwO4tuyE8bcP4o5eNvWZIh/ips5w5ljIdA5+/24brwLGxpt5gaDXsLrdX+N8o073RaCouDRi2KbZZH/OAvsVoJSvhe4eoS1V0I2XMR3hBQs0eYW901rYhgZCH8YUfTQlmzBhAL7+v3+SSynsDy6MgPwAuABPt//kUVP9nDx5ucnOUQaTi0cE1KKxJur2E/hU8igOVqCsO5gXGbxzsX4A7a7lxgl9ofnEMYclrsVzwrZ9OJxqTFXMPMeA0y/BzhyGuAEYu1cj0lcGW2R23KwQmMpgmkVWL7vJlMk57hCIqg9k54KcJZZYedwaVusY1lNfaFcKVfmdNdpoGNeeUz0LMzpF2pX9cVqp+GrZduYR1NJxW0rzMSmx8sqnF12rve6tmpT6lrcVnXKc221XkP4KBlRr8QWgeUBMJcrwypltVrCsUPwEwR2T8fPJQAA");
const stereo = fixture("H4sIAAAAAAACA+1azWsTQRR/m7RJiVIKfqCgsi0FPbQxafZQFDGmVnqp1M+D1NZNZpeE7GSX3UmporAB/TM8iB78OHnz4EHBY/8CT72I4FkhB1HfTDbN1oqgXrbyHhvmN28+3m/e722GQABAt8Vtb9E4pwOabLlnzDQCl0PPRmzfsgAmspyZQitPhI/tL7qmhoaeQqbbyd1IoK0opuujnbIkuvJkdTP9PUS2l3IJpXqxI4mmz9/KdF8mMqMxpiqnFzCbb5PKdFdTJf1J/wQzXT8Wff+n5z/Nf4OzXaRczJH+9P4TVdKfqJL+dFWR/kSV9CeqpD9R/furajxHSaX3n5JK+lNSSX/6UUX6U1JJf0oq6U9J/Y+vquTqDzC0xF13DYk6fK3OJOOPC0ZdfgBuvgHYANDUM7BtnZ39MvzWUvg8Er7ZRLwsmipmdhCzv9vGzhB/FDd1hrOGiUDn7NfnuvZOTRyvM8fvrwrcduvnKJ95o2UjGAt4b6PIJlnPf4T5lh2jtLftO3oPa68CUXVkcgMRsNicZe4Z5o5jpGBMNpIe2qwVsEDVehiGx+W/c7A9XD4A8ALgHvbvfh1GT3bfyPUPDxfCDGINkwuHAiGC2N4lXCnxCeRQG4igxvZE7bAUIcKbOO9O7Jy4Hp6DirrV7mY8GYiaG51NnruAR38AMPoe4OBJgKOItdNtJlAfrcQt0ddpW6Fgcfmm5znxQsk0UGYElWfClQFOMVMtVgLbrGmaNb2YL+QLU7rTqKJjWnoM9BSn9LnKZb0006x6UrrX02iytLhlqnqsuTwvw1n5xtV2y5Jz9rdMbskx6bmyuFRBeD8eUS9E1gNzfWDMFraGpFUqMcc/gh+nwDq5fyYAAA==");
for (const [name, bytes] of Object.entries({ front, tail, sbr, stereo })) {
  const seconds = Number(run(bytes));
  assert.ok(seconds >= 1.95 && seconds < 2.2, name + " played " + seconds);
  console.log(name, seconds);
}

function edited(tag, offset, value) {
  const bytes = Buffer.from(front);
  const at = bytes.indexOf(tag);
  assert.notEqual(at, -1);
  bytes.writeUInt32BE(value, at + offset);
  return bytes;
}
const moov = front.indexOf("moov") - 4;
const audio = front.indexOf("mdat") + 4;
const track = front.indexOf("trak") - 4;
const size = front.readUInt32BE(track);
const twoTracks = Buffer.concat([front.subarray(0, track), front.subarray(track, track + size), front.subarray(track)]);
twoTracks.writeUInt32BE(front.readUInt32BE(moov) + size, moov);
const overCap = Buffer.alloc(32 * 1024 * 1024 + 128);
tail.copy(overCap);

const empty = Buffer.from(front);
empty.fill(0, audio);
for (const [name, bytes] of Object.entries({
  playlist: Buffer.from("ffconcat version 1.0\n"),
  truncated: front.subarray(0, -1),
  incompleteIndex: tail.subarray(0, -32),
  noSamples: edited("stsz", 12, 0),
  hugeTimeTable: edited("stts", 8, 0xffffffff),
  hugeOffsets: edited("stco", 8, 0xffffffff),
  tooManySamples: edited("stsz", 12, 0xffffffff),
  excessiveDuration: edited("mdhd", 20, 0x7fffffff),
  excessiveMovie: edited("mvhd", 20, 0x7fffffff),
  twoTracks,
  overCap,
  badOffset: edited("stco", 12, 0x7fffffff),
  noTrack: edited("trak", 0, 0),
  duplicateIndex: Buffer.concat([front, front.subarray(moov, moov + front.readUInt32BE(moov))]),
  alias: edited("url ", 0, 0x616c6973),
  external: edited("url ", 4, 0),
  empty,
})) assert.equal(run(bytes), "unknown\n", name);

// An edit can trim samples. It cannot synthesize hours of audio.
const editedTime = run(edited("elst", 12, 0x7fffffff));
assert.ok(editedTime === "unknown\n" || (Number(editedTime) > 0 && Number(editedTime) <= 2.2));
