import { z } from 'zod';
import { offlineAdapters } from '../../../lib/offline.ts';
import { runWithSteps, type RunMessage } from '../../../lib/run.ts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const Body = z.strictObject({
  question: z.string().min(1).max(500),
  noEvidence: z.boolean().optional(),
});

/** POST { question, noEvidence? } and read one JSON message per line as the workflow runs. */
export async function POST(request: Request): Promise<Response> {
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Send { "question": string, "noEvidence"?: boolean }' }, { status: 400 });
  const { question, noEvidence } = parsed.data;

  // Swap offlineAdapters() for your real search tool and Jev runner (see README).
  const deps = { ...offlineAdapters({ noEvidence, delayMs: 600 }), signal: request.signal };

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (message: RunMessage) => {
        try { controller.enqueue(encoder.encode(JSON.stringify(message) + '\n')); } catch { /* client went away */ }
      };
      await runWithSteps({ question }, deps, send);
      try { controller.close(); } catch { /* already closed */ }
    },
  });
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } });
}
