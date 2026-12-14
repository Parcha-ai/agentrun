import type { IncomingMessage, ServerResponse } from "node:http";
import { invalid } from "../errors.js";
import type { SlackPosts } from "../slack.js";
import { webhookRotated, webhookSaved } from "../trigger-secrets-shown.js";
import type { Json } from "../validate.js";
import type { Webhooks } from "../webhooks.js";

type DeliveryChannel = Pick<Webhooks, "remove" | "test" | "attemptsView" | "redeliver">;

interface OutboundDeps {
  webhooks: DeliveryChannel & Pick<Webhooks, "view" | "hears" | "save" | "rotate">;
  slack: DeliveryChannel & Pick<SlackPosts, "slackView" | "saveSlack">;
  bodyOf(req: IncomingMessage): Promise<Json>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
  mayHoldSecrets(req: IncomingMessage): boolean;
  watchRunning(): void;
}

export function outboundRoutes({ webhooks, slack, bodyOf, send, mayHoldSecrets, watchRunning }: OutboundDeps) {
  // Slack and webhooks use the same outbox operations, each on its own channel.
  function deliveries(channel: DeliveryChannel) {
    return {
      async remove(res: ServerResponse) {
        await channel.remove();
        return void res.writeHead(204, { "cache-control": "no-store" }).end();
      },
      async test(res: ServerResponse) {
        return send(res, 200, await channel.test());
      },
      async list(res: ServerResponse) {
        return send(res, 200, await channel.attemptsView());
      },
      async redeliver(res: ServerResponse, id: string) {
        return send(res, 200, await channel.redeliver(id));
      },
    };
  }

  return {
    webhook: deliveries(webhooks),
    slack: deliveries(slack),

    getWebhook(res: ServerResponse) {
      return send(res, 200, webhooks.view());
    },
    async saveWebhook(req: IncomingMessage, res: ServerResponse) {
      // Never through `idempotent`: its record would keep the answer, and the first one holds the secret.
      // Its minted secret to the owner's session alone (trigger-secrets-shown.ts); the token gets its metadata and the words.
      const body = await bodyOf(req);
      const listening = webhooks.hears("computer.process_exited");
      const saved = await webhooks.save(body);
      if (!listening) {
        watchRunning();
      }
      return send(res, saved.created ? 201 : 200, webhookSaved(saved.view, saved.secret, mayHoldSecrets(req)));
    },
    async rotateWebhookSecret(req: IncomingMessage, res: ServerResponse) {
      // A secret write: the dispatch's one check let only the owner's session this far (trigger-secrets-shown.ts). Never
      // through `idempotent`, whose record would keep the secret. It takes no body, as a trigger's rotation takes none.
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        throw invalid([{ field: "body", reason: "not_allowed", message: "Rotating the webhook's secret takes no body: send none, and the new secret is made here." }]);
      }
      const rotated = await webhooks.rotate();
      return send(res, 200, webhookRotated(rotated.view, rotated.secret), { "cache-control": "no-store" });
    },

    getSlack(res: ServerResponse) {
      return send(res, 200, slack.slackView());
    },
    async saveSlack(req: IncomingMessage, res: ServerResponse) {
      // A body with `url` is a secret write: the dispatch's one check let only the owner's session this far
      // (slack.ts registers it). The URL is never in the answer.
      const saved = await slack.saveSlack(await bodyOf(req));
      return send(res, saved.created ? 201 : 200, saved.view);
    },
  };
}
