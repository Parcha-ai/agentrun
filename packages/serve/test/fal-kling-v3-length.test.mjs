import assert from "node:assert/strict";
import test from "node:test";

// Kling v3's text-to-video and image-to-video, pro and standard, bill per second of the video, and fal's OpenAPI for
// each (read 2026-12-08) names the field that sets it: `duration`, "the duration of the generated video in seconds",
// "3" to "15", default "5". Each also takes `multi_prompt`, a list of shots that "divides the video into multiple
// shots", each with its own duration; the OpenAPI does not say whether such a video is billed at `duration` or at
// its shots' sum, so a multi-shot job is not priced from either.
const load = () => import("../dist/fal-price.js");
const V3 = ["fal-ai/kling-video/v3/pro/text-to-video", "fal-ai/kling-video/v3/pro/image-to-video", "fal-ai/kling-video/v3/standard/text-to-video", "fal-ai/kling-video/v3/standard/image-to-video"];
const start = { start_image_url: "https://v3.fal.media/files/a/start.png" };
const inputOf = (endpoint, more) => ({ prompt: "a fox in the snow", ...(endpoint.endsWith("image-to-video") ? start : {}), ...more });

test("each Kling v3 text- and image-to-video endpoint is counted from its duration, in seconds", async () => {
  const { unitsBefore } = await load();
  for (const endpoint of V3) {
    const units = unitsBefore(endpoint, "seconds", inputOf(endpoint, { duration: "10" }));
    assert.equal(units.units, 10, `${endpoint}: ${JSON.stringify(units)}`);
    assert.equal(units.from, "duration");
  }
});

test("serve's table prices each of them by length", async () => {
  const { falTable } = await load();
  const table = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry]));
  for (const endpoint of V3) assert.ok(table.get(endpoint)?.units?.includes("seconds"), `${endpoint}: ${JSON.stringify(table.get(endpoint))}`);
});

test("a multi-shot job is not priced from duration or from its shots: either could be the length fal bills", async () => {
  const { unitsBefore } = await load();
  const shots = [{ prompt: "the fox runs", duration: "5" }, { prompt: "the fox sleeps", duration: "10" }];
  for (const endpoint of V3) {
    const units = unitsBefore(endpoint, "seconds", inputOf(endpoint, { duration: "5", multi_prompt: shots }));
    assert.match(units.unknown ?? "", /multi_prompt/, `${endpoint}: ${JSON.stringify(units)}`);
  }
  // An empty or null multi_prompt is no shots: the job is one shot of its duration.
  for (const multi_prompt of [null, []]) assert.equal(unitsBefore(V3[0], "seconds", inputOf(V3[0], { duration: "7", multi_prompt })).units, 7);
});

test("a job that names no duration is still not priced at the model's default", async () => {
  const { unitsBefore } = await load();
  for (const endpoint of V3) assert.match(unitsBefore(endpoint, "seconds", inputOf(endpoint, {})).unknown ?? "", /names no length/, endpoint);
});
