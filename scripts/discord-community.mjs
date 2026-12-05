import { readFileSync } from 'node:fs';
import { blockLabel } from './changes.mjs';
import { editDiscordRelease, releaseEditorInput } from './discord-release-editor.mjs';
import { isMain } from './is-main.mjs';
import { getJson } from './release-ci-gate.mjs';

const starStep = 100;
const firstMilestone = 1300;
const starTask = 'community:discord-stars';
const starEnvironment = 'Discord star milestones';
const formatCount = new Intl.NumberFormat('en-US');
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
const packageBreakingLabel = 'breaking, by package';

function releaseSections(notes) {
  const sections = new Map([['changes', []]]);
  let section = sections.get('changes');
  for (const line of notes.replace(/<!--[^]*?-->/g, '').split(/\r?\n/)) {
    const heading = blockLabel.exec(line)?.[1] ?? /^#{1,6} +(.+?)[ \t]*$/.exec(line)?.[1];
    if (heading) {
      const name = heading.trim().toLowerCase();
      if (!sections.has(name)) sections.set(name, []);
      section = sections.get(name);
      continue;
    }
    // release-notes.mjs writes the package entries as one list followed by a blank line and the root changelog.
    if (section === sections.get(packageBreakingLabel) && !line.trim()) {
      if (section.length) section = sections.get('changes');
      continue;
    }
    section.push(line);
  }
  return sections;
}

const bullet = /^[-*] +/;

function noteBlocks(lines = []) {
  return lines.join('\n').split(/\n(?:[ \t]*\n|(?=[-*] ))/)
    .filter(block => !/^[ \t]+[-*] /.test(block))
    .map(block => block.split(/\n[ \t]+[-*] /, 1)[0].trim())
    .filter(Boolean);
}

function excerpt(note, limit, preferSentences = false) {
  const text = note.replace(bullet, '').replace(/\[([^\]\n]+)\]\([^\n)]+\)/g, '$1').replace(/\s+/g, ' ').trim();
  if (preferSentences) {
    const parts = sentences.segment(text)[Symbol.iterator]();
    const first = parts.next().value?.segment.trim() ?? '';
    const second = parts.next().value?.segment.trim() ?? '';
    const opening = [first, second].filter(Boolean).join(' ');
    if (opening.length <= limit) return opening;
    if (first.length >= 60 && first.length <= limit) return first;
  }
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 1).toWellFormed();
  const words = prefix.slice(0, prefix.lastIndexOf(' ') > 0 ? prefix.lastIndexOf(' ') : prefix.length);
  const balanced = words.split('`').length % 2 === 0 ? words.slice(0, words.lastIndexOf('`')).trimEnd() : words;
  return `${balanced || words.replaceAll('`', '')}…`;
}

export function releaseEmbed({ tag, url, notes, packages = [], copy }) {
  if (!/^https:\/\/github\.com\/Parcha-ai\/agentrun\/releases\/tag\/v[\w.-]+$/.test(url) || !url.endsWith(`/${tag}`)) {
    throw new Error('The published AgentRun release URL does not match its tag.');
  }
  const sections = releaseSections(notes);
  const changes = noteBlocks(sections.get('changes'))
    .filter(note => note.replace(bullet, '') !== 'Package changes only; see the package changelogs.');
  const intro = changes[0] && !bullet.test(changes[0]) ? changes[0] : '';
  const summary = excerpt(intro, 240, true);
  const rootHighlights = changes.filter(note => bullet.test(note));
  const sourceHighlights = rootHighlights.length ? rootHighlights : packages.flatMap(({ name, changes: packageNotes }) => {
    const sections = releaseSections(packageNotes);
    const [entry] = noteBlocks(sections.get('changes'));
    return entry ? [`\`${name}\` · ${entry.replace(bullet, '')}`] : [];
  });
  const highlights = copy?.highlights ?? sourceHighlights.slice(0, 4).map(note => excerpt(note, 240, true));
  const headline = copy?.headline ?? 'What shipped';
  const warnings = [packageBreakingLabel, 'breaking', 'upgrading and going back']
    .map(name => noteBlocks(sections.get(name))[0]).filter(Boolean);
  const slots = Math.max(1, warnings.length);
  const warningLimit = Math.floor((1024 - 2 * (slots - 1)) / slots);
  const upgrade = warnings.map(note => excerpt(note, warningLimit)).join('\n\n');
  const install = (sections.get('install') ?? []).join('\n');
  const command = /^- Launcher and CLI: (`npx @parcha\/agentrun@[^`\s]+`)/m.exec(install)?.[1]
    ?? /^- Server: (`npx @parcha\/agentrun-serve@[^`\s]+`)/m.exec(install)?.[1];
  const fullNotes = `[Full changelog and install options](${url})`;
  return {
    title: `AgentRun ${tag}`,
    url,
    color: 0x5865f2,
    description: [copy ? '' : summary, highlights.length ? [`**${headline}**`, ...highlights.map(line => `• ${line}`)].join('\n\n') : '', command ? '' : fullNotes]
      .filter(Boolean).join('\n\n'),
    fields: [
      ...(upgrade ? [{ name: 'Before you upgrade', value: upgrade }] : []),
      ...(command ? [{ name: 'Install', value: `${command}\n${fullNotes}` }] : []),
    ],
  };
}

async function announceRelease({ tag, notes, url, changelogRoot, webhookUrl, agentId, key }) {
  let input;
  if (changelogRoot) {
    try {
      input = releaseEditorInput({ tag, notes, changelogRoot });
    } catch {
      console.log('::warning::Could not read package changelogs for Discord. Using the published notes.');
    }
  }
  const content = { tag, notes, url, packages: input?.packages };
  let embed = releaseEmbed(content);
  if (input && agentId && key) {
    try {
      const edited = await editDiscordRelease({ agentId, key, input });
      embed = releaseEmbed({ ...content, copy: edited.copy });
      console.log(`AgentRun edited ${tag} (run ${edited.id}).`);
    } catch (error) {
      console.log(`::warning::Using changelog highlights for ${tag}: ${error.message}.`);
    }
  } else if (input) {
    console.log('::notice::Discord editor is unconfigured. Using changelog highlights.');
  }
  return discordRequest(webhookUrl, embed);
}

function webhook(raw) {
  const value = raw?.trim() ?? '';
  if (!/^https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(value)) {
    throw new Error('Expected a Discord webhook URL in the Actions secret.');
  }
  return value;
}

export async function discordRequest(raw, embed, fetchImpl = fetch) {
  const url = webhook(raw);
  const posting = Boolean(embed);
  const request = posting ? {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
  } : { method: 'GET' };

  let response;
  try {
    response = await fetchImpl(posting ? `${url}?wait=true` : url, {
      ...request, redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(posting ? 'Discord delivery is unconfirmed. Check the channel before retrying.' : 'Discord could not be reached.');
  }
  if (!response.ok) throw new Error(`Discord returned HTTP ${response.status}.`);
  const result = await response.json().catch(() => null);
  if (!result?.id || !result.channel_id) throw new Error('Discord did not return a delivery receipt.');
  return { id: result.id, channelId: result.channel_id, guildId: result.guild_id };
}

export async function notifyStars({ repository, sha, token, webhookUrl, fetchImpl = fetch }) {
  const base = `https://api.github.com/repos/${repository}`;
  const read = url => getJson(url, { token, fetchImpl });
  const { stargazers_count: stars } = await read(base);
  if (!Number.isSafeInteger(stars) || stars < 0) throw new Error('GitHub did not return a valid star count.');

  const milestone = Math.floor(stars / starStep) * starStep;
  if (milestone < firstMilestone) return null;

  const query = new URLSearchParams({ task: starTask, environment: starEnvironment, per_page: '1' });
  const [latest] = await read(`${base}/deployments?${query}`);
  if (latest && !Number.isSafeInteger(latest.payload?.milestone)) throw new Error('Invalid Discord milestone record.');
  if (latest?.payload.milestone >= milestone) return null;

  // Reserve the milestone before contacting Discord. A timeout or interrupted run cannot trigger a second post.
  // Deployment records are durable and require no token with permission to write repository contents.
  webhook(webhookUrl);
  const write = (path, data) => fetchImpl(`${base}/deployments${path}`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(20_000),
  });
  const reserve = await write('', {
    ref: sha, task: starTask, environment: starEnvironment, production_environment: false,
    auto_merge: false, required_contexts: [], payload: { milestone },
    description: `Reserve the ${formatCount.format(milestone)}-star Discord announcement`,
  });
  if (reserve.status !== 201) throw new Error(`GitHub returned HTTP ${reserve.status} when reserving the Discord milestone.`);
  const { id: deploymentId } = await reserve.json();
  if (!Number.isSafeInteger(deploymentId)) throw new Error('GitHub did not return the milestone record ID.');

  const result = await discordRequest(webhookUrl, {
    title: `⭐ AgentRun passed ${formatCount.format(milestone)} GitHub stars`,
    url: `https://github.com/${repository}`,
    color: 0xf7bd45,
    description: 'Thanks to everyone starring AgentRun, filing issues, and sharing what they build.',
    fields: [{ name: 'GitHub stars', value: formatCount.format(stars), inline: true }],
    footer: { text: 'AgentRun community' },
  }, fetchImpl);
  const recorded = await write(`/${deploymentId}/statuses`, {
    state: 'success', description: `Discord message ${result.id}`, auto_inactive: false,
  });
  if (recorded.status !== 201) {
    throw new Error(`Discord received message ${result.id}. GitHub returned HTTP ${recorded.status} when recording delivery.`);
  }
  return result.id;
}

if (isMain(import.meta)) {
  const [mode, first, second, third, changelogRoot] = process.argv.slice(2);
  const { DISCORD_WEBHOOK_URL: url, GITHUB_REPOSITORY: repository, GITHUB_SHA: sha, GH_TOKEN: token } = process.env;
  try {
    if (mode === 'release') {
      if (url) {
        const receipt = await announceRelease({
          tag: first, notes: readFileSync(second, 'utf8'), url: third, changelogRoot, webhookUrl: url,
          agentId: process.env.DISCORD_RELEASE_EDITOR_AGENT_ID, key: process.env.DISCORD_RELEASE_EDITOR_API_KEY,
        });
        console.log(`Posted release ${first} to Discord (message ${receipt.id}).`);
      } else {
        console.log('::notice::Discord release notification skipped: DISCORD_RELEASES_WEBHOOK_URL is unset.');
      }
    } else if (mode === 'stars') {
      const messageId = await notifyStars({ repository, sha, token, webhookUrl: url });
      console.log(messageId ? `Posted Discord star milestone (message ${messageId}).` : 'No new star milestone.');
    } else if (mode === 'verify') {
      const { guildId, channelId } = await discordRequest(url);
      if (guildId !== first || channelId !== second) throw new Error('Webhook points to an unexpected Discord channel.');
      console.log('Discord webhook verified in the expected channel.');
    } else {
      throw new Error('Expected release, stars or verify.');
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
