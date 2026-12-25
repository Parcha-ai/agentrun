import { summaryRoom } from "@parcha/agentrun-kernel/process";
import type { CompactionSettings } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";

/** When pi summarises a session's conversation, for each model it can run on, from that model's own window (the kernel's
 *  summaryRoom): pi's fixed counts suit no window alike, and a small one could not hold what they keep. The summary is
 *  made where the free room starts, before the next request, never in the background ahead of it: a background one starts
 *  sooner, and one still out when the run ends is paid for and used by nothing. */
export const compactionBy = (models: Models): CompactionSettings => ({
  modelOverrides: Object.fromEntries(models.getModels().map(({ provider, id, contextWindow }) => {
    const { free, kept } = summaryRoom(contextWindow);
    return [`${provider}/${id}`, { reserveTokens: free, keepRecentTokens: kept, backgroundTokens: 0 }];
  })),
});
