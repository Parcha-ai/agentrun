import assert from "node:assert/strict";

export async function* timelineFrames(server, runId, signal, { after, limit } = {}) {
  const url = new URL(`/v2/runs/${runId}/timeline`, server.url);
  if (limit !== undefined) url.searchParams.set("limit", String(limit));
  const response = await fetch(url, {
    headers: {
      authorization: `Bearer ${server.token}`, accept: "text/event-stream",
      ...(after === undefined ? {} : { "Last-Event-ID": String(after) }),
    },
    signal,
  });
  assert.equal(response.status, 200);
  let pending = "";
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    pending += text;
    let boundary;
    while ((boundary = pending.indexOf("\n\n")) !== -1) {
      const frame = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);
      if (frame.startsWith(":")) continue;
      const lines = Object.fromEntries(frame.split("\n").map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon), line.slice(colon + 1).trimStart()];
      }));
      yield { event: lines.event, id: lines.id, data: JSON.parse(lines.data) };
    }
  }
}
