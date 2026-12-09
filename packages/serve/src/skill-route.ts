import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { ApiError } from './errors.js';
import { serveFile } from "./serve-file.js";

/** Static public instructions from this installed build, never configuration or user data. */
export async function answerSkill(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new ApiError('method_not_allowed', 'The skill supports GET and HEAD.', {}, { allow: 'GET, HEAD' });
  }
  const path = req.url?.split('?')[0];
  let file = 'agentrun-serve/SKILL.md';
  if (path !== '/skills/agentrun-serve/SKILL.md') {
    const relative = path?.slice('/skills/agentrun-create/'.length) ?? '';
    const manifest = JSON.parse(await readFile(serveFile('dist/skills/agentrun-create/manifest.json'), 'utf8')) as { files: Record<string, string> };
    if (!/^[A-Za-z0-9_./-]+$/.test(relative) || relative.split('/').some(part => part === '.' || part === '..' || !part) || (relative !== 'manifest.json' && !Object.hasOwn(manifest.files, relative))) {
      throw new ApiError('not_found', 'No published skill file at this path.');
    }
    file = `agentrun-create/${relative}`;
  }
  const body = await readFile(serveFile(`dist/skills/${file}`));
  res.writeHead(200, {
    'content-type': file.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}
