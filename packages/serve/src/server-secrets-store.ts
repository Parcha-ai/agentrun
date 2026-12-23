// The server's own secrets as one redaction list, over the one store: each trigger source's sealed settings and the
// outbound webhook's signing secret are store rows (sealed-settings-store.ts, store.triggerSettings; the webhook's under
// adapter webhook-out, webhooks.ts); the owner's API token (.token, the CLI reads it) and the sign-in session secret stay
// beside the store (server-secrets.ts besideTheStore). The list is the one the server never shows (server.ts
// serverSecrets): what a run shows, what learning keeps and what the server answers are cut of it.
import { type AccountStore, openAccount } from "./email/account.js";
import { addressForms, type CalendarStore, openCalendar } from "./calendar/address.js";
import { sealedSettingsOverStore, type SealedSettingsOverStore } from "./sealed-settings-store.js";
import { besideTheStore, type ServerSecrets } from "./server-secrets.js";
import { SEAL_KEY_ENV, sealKeyIn } from "./tool-keys.js";
import type { TriggerAdapter } from "./trigger-adapter.js";
import { SLACK_CHANNEL, SLACK_URL_SPEC, slackUrlForms } from "./slack.js";
import { WEBHOOK_CHANNEL, WEBHOOK_SECRET_SPEC } from "./webhooks.js";
import type { TriggerSettings } from "./store/index.js";

/** The store slice this layer needs (handed to each adapter's sealed settings). */
type ServerSecretsStore = { readonly triggerSettings: Pick<TriggerSettings, "get" | "put" | "removeScope">; flush(): Promise<void> };

/** The server's own secrets over the store: what it keeps beside the store (besideTheStore), the outbound webhook's
 *  signing secret and each one it held before (adapter webhook-out, retired ones too, so a secret replaced or removed stays
 *  on the list across restarts), and every adapter's sealed settings, store rows, which are returned too, by id, for the
 *  server to keep using. Loads each adapter's settings before it answers (awaited once at start), so the redaction
 *  list is whole from the first use. A value that does not open is said to `say`. */
export async function openServerSecretsOverStore(
  store: ServerSecretsStore,
  data: string,
  env: NodeJS.ProcessEnv,
  adapters: readonly Pick<TriggerAdapter, "id" | "settings">[],
  say: (fields: Record<string, string>) => void = () => {},
): Promise<{ secrets: ServerSecrets; settings: Map<string, SealedSettingsOverStore>; reload: () => Promise<void> }> {
  // The server always has its seal key (seal-key.ts bootSealKey, at its start): no setting is ever kept in the clear.
  const key = sealKeyIn(env[SEAL_KEY_ENV], "the server's own secrets");
  const secrets = besideTheStore(data);
  // The outbound webhook's secret, and each it held before, kept in the store (webhooks.ts). Its secret not opening under
  // this seal key is said in the webhook's own words, naming the data directory.
  const webhookSettings = sealedSettingsOverStore(store, WEBHOOK_CHANNEL, WEBHOOK_SECRET_SPEC, key, (fields) =>
    fields.condition === "trigger_setting_unopened" ? say({ condition: "unreadable", name: SEAL_KEY_ENV, data, effect: "this server's webhook secret cannot be read under this seal key, so it is not cut", level: "warn" }) : say(fields),
  );
  await webhookSettings.load();
  secrets.add("webhook", () => webhookSettings.values());
  // Slack's incoming-webhook URL, and each it held before (slack.ts): the URL is the credential, cut as a secret is.
  const slackSettings = sealedSettingsOverStore(store, SLACK_CHANNEL, SLACK_URL_SPEC, key, (fields) =>
    fields.condition === "trigger_setting_unopened" ? say({ condition: "unreadable", name: SEAL_KEY_ENV, data, effect: "this server's Slack URL cannot be read under this seal key, so it is not cut", level: "warn" }) : say(fields),
  );
  await slackSettings.load();
  secrets.add("slack", () => slackSettings.values().flatMap(slackUrlForms));
  const settings = new Map<string, SealedSettingsOverStore>();
  for (const adapter of adapters) {
    if (!adapter.settings) continue;
    const adapterSettings = sealedSettingsOverStore(store, adapter.id, adapter.settings, key, say);
    await adapterSettings.load();
    settings.set(adapter.id, adapterSettings);
    secrets.add(`trigger-settings:${adapter.id}`, () => adapterSettings.values());
    // A PEM key's lines, its short last one too, and the key whole: listed with no floor.
    secrets.add(`trigger-settings-pem:${adapter.id}`, () => adapterSettings.pemValues(), { whole: true });
  }
  // What another server on the store saved, replaced or removed since: read into each (settings-follow.ts).
  const reload = async () => {
    for (const held of [webhookSettings, slackSettings, ...settings.values()]) await held.reload();
  };
  return { secrets, settings, reload };
}

/** Retain each value for this server's lifetime, including values replaced or deleted after startup. */
export function retainedAccountSecrets(store: AccountStore & CalendarStore, sealKey: Buffer) {
  // The email account's password (email/account.ts), and each one saved since this server started: cut from everything
  // it shows, so a tool's error or a model's text that ever echoed it shows it nowhere.
  const emailPasswords = new Set<string>();
  const heldEmailPassword = async () => {
    const password = (await openAccount(store, sealKey).catch(() => undefined))?.password;
    if (password) emailPasswords.add(password);
  };
  // The calendar's iCal address (calendar/address.ts), in each of its forms, and each one saved since this server started:
  // the address reads the calendar, so it is cut from everything the server shows, as a password is.
  const calendarAddresses = new Set<string>();
  const heldCalendar = async () => {
    const url = (await openCalendar(store, sealKey).catch(() => undefined))?.url;
    if (url) for (const form of addressForms(url)) calendarAddresses.add(form);
  };
  return { heldEmailPassword, heldCalendar, emailValues: () => [...emailPasswords], calendarValues: () => [...calendarAddresses] };
}
