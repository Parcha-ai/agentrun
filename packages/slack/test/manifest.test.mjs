// The Slack app's manifest (manifest.json) and the README's link that creates an app from it: the link carries the
// manifest as it is, and the manifest asks for what the bridge uses (the events it handles, the scopes it posts with,
// Socket Mode, the agent view).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

test("the README's create-app link carries manifest.json as it is", () => {
  const links = [...readme.matchAll(/\((https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=[^)\s]+)\)/g)].map((m) => m[1]);
  assert.equal(links.length, 1, "one create-app link");
  const carried = JSON.parse(new URL(links[0]).searchParams.get("manifest_json"));
  assert.deepEqual(carried, manifest, "the link is stale: make it again from manifest.json (encodeURIComponent(JSON.stringify(manifest)))");
});

test("the manifest asks for the bridge's events and scopes, with Socket Mode and the agent view", () => {
  assert.deepEqual(manifest.settings.event_subscriptions.bot_events.toSorted(), ["app_mention", "message.channels", "message.groups", "message.im"]);
  for (const scope of ["app_mentions:read", "channels:history", "groups:history", "im:history", "chat:write", "assistant:write"]) {
    assert.ok(manifest.oauth_config.scopes.bot.includes(scope), scope);
  }
  assert.equal(manifest.settings.socket_mode_enabled, true);
  assert.equal(manifest.features.bot_user.always_online, true);
  assert.equal(typeof manifest.features.agent_view.agent_description, "string");
});
