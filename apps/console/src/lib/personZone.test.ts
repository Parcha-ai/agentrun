import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "./client";

afterEach(() => { vi.restoreAllMocks(); });

function browser() {
  let zone: string | undefined = "America/New_York";
  const original = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...original.call(this), timeZone: zone! };
  });
  let offer: unknown = true;
  let lose = false;
  const posts: { path: string; key: string | null; body: string }[] = [];
  const client = createClient({ fetch: async (url, init) => {
    if (url === "/v2/capabilities") {
      if (offer === null) throw new Error("offline");
      return Response.json({ features: { messages: { time_zone: offer } } });
    }
    posts.push({ path: String(url), key: new Headers(init?.headers).get("idempotency-key"), body: String(init?.body) });
    if (lose) { lose = false; throw new Error("lost"); }
    return Response.json({});
  } });
  return {
    client, posts,
    read: (value: unknown) => { offer = value; return client.capabilities(); },
    move: (name?: string) => { zone = name; },
    loseNext: () => { lose = true; },
  };
}

const asked = "2026-04-02T01:00:00Z";
const start = { input: { content: "Today" }, file_ids: ["file1"] };
for (const { name, body, path, send } of [
  { name: "start", body: start, path: "/v2/agents/a/runs", send: (c, k) => c.startRun("a", start, k) },
  { name: "message", body: { content: "Today" }, path: "/v2/runs/r/messages", send: (c, k) => c.sendMessage("r", "Today", k) },
  { name: "reply", body: { content: "Today", question_asked_at: asked }, path: "/v2/runs/r/messages", send: (c, k) => c.sendMessage("r", "Today", k, asked) },
] satisfies { name: string; body: object; path: string; send: (c: ReturnType<typeof createClient>, k: string) => Promise<unknown> }[]) {
  it(`${name} takes the browser zone once per key, including a retry after a lost response`, async () => {
    const b = browser();
    await b.read(true);
    b.loseNext();
    await expect(send(b.client, "one")).rejects.toThrow("lost");
    b.move("Asia/Tokyo");
    await send(b.client, "one");
    await send(b.client, "two");
    expect(b.posts[0]).toMatchObject({ path, key: "one" });
    expect(JSON.parse(b.posts[0].body)).toEqual({ ...body, time_zone: "America/New_York" });
    expect(b.posts[1]).toEqual(b.posts[0]);
    expect(JSON.parse(b.posts[2].body)).toEqual({ ...body, time_zone: "Asia/Tokyo" });
    expect(start).not.toHaveProperty("time_zone");
  });

  it(`${name} omits the field without an offer or a named zone`, async () => {
    const b = browser();
    await send(b.client, "before");
    await expect(b.read(null)).rejects.toThrow("offline");
    b.loseNext();
    await expect(send(b.client, "offline")).rejects.toThrow("lost");
    await b.read(true);
    await send(b.client, "offline");
    for (const offer of [false, undefined, "true"]) {
      await b.read(offer);
      await send(b.client, String(offer));
    }
    await b.read(true);
    for (const zone of ["+05:30", "-04", "", undefined]) {
      b.move(zone);
      await send(b.client, "zone-" + zone);
    }
    for (const post of b.posts) expect(JSON.parse(post.body)).toEqual(body);
  });

  it(`${name} omits UTC aliases and Etc zones but sends regions at zero offset`, async () => {
    const b = browser();
    await b.read(true);
    for (const zone of ["UTC", "UCT", "Universal", "Zulu", "Greenwich", "GMT", "GMT0", "Etc/UTC", "Etc/GMT+5", "Etc/Unknown"]) {
      b.move(zone);
      await send(b.client, zone);
      expect(JSON.parse(b.posts.at(-1)!.body), zone).toEqual(body);
    }
    for (const zone of ["Europe/London", "Africa/Abidjan", "Atlantic/Reykjavik"]) {
      b.move(zone);
      await send(b.client, zone);
      expect(JSON.parse(b.posts.at(-1)!.body)).toEqual({ ...body, time_zone: zone });
    }
  });

  it(`${name} loses the offer on a failed refresh until the next good read, preserving a pending retry`, async () => {
    const b = browser();
    await b.read(true);
    b.loseNext();
    await expect(send(b.client, "pending")).rejects.toThrow("lost");
    await expect(b.read(null)).rejects.toThrow("offline");
    b.move("Asia/Tokyo");
    await send(b.client, "offline");
    expect(JSON.parse(b.posts[1].body)).toEqual(body);
    await send(b.client, "pending");
    expect(b.posts[2]).toEqual(b.posts[0]);
    expect(JSON.parse(b.posts[2].body)).toEqual({ ...body, time_zone: "America/New_York" });
    await b.read(true);
    await send(b.client, "restored");
    expect(JSON.parse(b.posts[3].body)).toEqual({ ...body, time_zone: "Asia/Tokyo" });
  });
}
