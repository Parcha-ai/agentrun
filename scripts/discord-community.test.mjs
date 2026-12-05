import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discordRequest, notifyStars, releaseEmbed } from './discord-community.mjs';
import { installLines, packageBreaking, releaseNotes } from './release-notes.mjs';

const repository = 'Parcha-ai/agentrun';
const repoUrl = `https://api.github.com/repos/${repository}`;
const webhookUrl = ['https://discord.com/api/webhooks', '42', 'test-key'].join('/');
const tag = 'v0.1.0-beta.56';
const releaseUrl = `https://github.com/${repository}/releases/tag/${tag}`;

test('release card includes the source summary and first upgrade note with the full release link', () => {
  const notes = 'New runner controls.\n\n**Upgrading and going back:**\n\n- The store stays at version 15.\n\n## Install\n';
  const embed = releaseEmbed({ tag, url: releaseUrl, notes });
  assert.equal(embed.title, `AgentRun ${tag}`);
  assert.equal(embed.url, releaseUrl);
  assert.match(embed.description, /^New runner controls\./);
  assert.ok(embed.description.includes(releaseUrl));
  assert.deepEqual(embed.fields, [{ name: 'Before you upgrade', value: 'The store stays at version 15.' }]);
  assert.throws(() => releaseEmbed({ tag, notes, url: '' }), /does not match/);
});

test('release card takes the first prose upgrade warning before later migration bullets', () => {
  const notes = [
    'New runner controls.',
    '',
    '**Upgrading and going back:**',
    '',
    'Drain old Postgres runners before deploying.',
    'Start the new server before restarting the runners.',
    '',
    '- The earlier migration is additive.',
    '',
    '**Known issues:**',
    '',
    '- Another note.',
  ].join('\n');
  assert.deepEqual(releaseEmbed({ tag, url: releaseUrl, notes }).fields, [{
    name: 'Before you upgrade',
    value: 'Drain old Postgres runners before deploying. Start the new server before restarting the runners.',
  }]);
});

test('an empty upgrade section cannot pick up a note from the next section', () => {
  const notes = 'Summary.\n\n**Upgrading and going back:**\n\n**Known issues:**\n\n- Another note.';
  assert.deepEqual(releaseEmbed({ tag, url: releaseUrl, notes }).fields, []);
});

test('a long changelog list yields short highlights and the versioned CLI install command', () => {
  const notes = [
    '- Deploy shows the destination workspace. ' + 'Details about deploy behavior. '.repeat(55),
    '  - Nested implementation details stay in the changelog.',
    '- New command `agentrun whoami`. It checks where your credentials point.',
    '- Agent races show a scorecard for each run.',
    '',
    '**Known issues:**',
    '- A third-party sandbox can time out.',
    '',
    '## Install',
    '- Server: `npx @parcha/agentrun-serve@0.1.0-beta.56`',
    '- Launcher and CLI: `npx @parcha/agentrun@0.4.42`',
  ].join('\n');
  const embed = releaseEmbed({ tag, url: releaseUrl, notes });
  assert.match(embed.description, /\*\*What shipped\*\*/);
  assert.match(embed.description, /Deploy shows the destination workspace\./);
  assert.match(embed.description, /`agentrun whoami`.*checks where your credentials point/);
  assert.match(embed.description, /Agent races show a scorecard/);
  assert.doesNotMatch(embed.description, /Nested implementation details|third-party sandbox/);
  assert.ok(embed.description.length < 1100);
  assert.deepEqual(embed.fields, [{ name: 'Install', value: `\`npx @parcha/agentrun@0.4.42\`\n[Full changelog and install options](${releaseUrl})` }]);
});

test('breaking changes stay visible and a long first sentence is shortened without dropping it', () => {
  const notes = [
    '**Breaking:**',
    '- Deploy stops if the saved agent is gone.',
    '',
    '**Changes:**',
    '- The CLI can wait for a particular message ' + 'while the server is busy '.repeat(30) + 'and then returns the result.',
  ].join('\n');
  const embed = releaseEmbed({ tag, url: releaseUrl, notes });
  assert.match(embed.description, /The CLI can wait for a particular message .*…/);
  assert.deepEqual(embed.fields, [{ name: 'Before you upgrade', value: 'Deploy stops if the saved agent is gone.' }]);
});

test('Discord sends an embed without pings and keeps the URL out of transport errors', async () => {
  const embed = { title: 'Release', description: '@everyone' };
  const receipt = await discordRequest(webhookUrl, embed, async (url, request) => {
    assert.equal(url, `${webhookUrl}?wait=true`);
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), { embeds: [embed], allowed_mentions: { parse: [] } });
    return Response.json({ id: '12', channel_id: '34' });
  });
  assert.equal(receipt.id, '12');
  await assert.rejects(discordRequest(webhookUrl, embed, async () => { throw new Error(webhookUrl); }), {
    message: 'Discord delivery is unconfirmed. Check the channel before retrying.',
  });
});

test('new hundreds starting at 1,300 are announced once, including after an unstar and restar', async () => {
  let stars = 1299;
  let deployment;
  const outgoing = [];
  const fetchImpl = async (url, request) => {
    if (url === repoUrl) return Response.json({ stargazers_count: stars });
    if (url.startsWith(`${repoUrl}/deployments?`)) return Response.json(deployment ? [deployment] : []);
    if (url === `${repoUrl}/deployments`) {
      const data = JSON.parse(request.body);
      assert.equal(data.auto_merge, false);
      deployment = { id: 123, payload: data.payload };
      return Response.json(deployment, { status: 201 });
    }
    if (url === `${repoUrl}/deployments/123/statuses`) {
      assert.equal(JSON.parse(request.body).description, 'Discord message 12');
      return Response.json({}, { status: 201 });
    }
    assert.equal(url, `${webhookUrl}?wait=true`);
    outgoing.push(JSON.parse(request.body).embeds[0]);
    assert.equal(deployment.payload.milestone, Math.floor(stars / 100) * 100, 'the record exists before delivery');
    return Response.json({ id: '12', channel_id: '34' });
  };
  const check = () => notifyStars({ repository, sha: 'a'.repeat(40), token: 'test', webhookUrl, fetchImpl });
  assert.equal(await check(), null);
  stars = 1303;
  assert.equal(await check(), '12');
  stars = 1299;
  assert.equal(await check(), null);
  stars = 1300;
  assert.equal(await check(), null);
  stars = 1402;
  assert.equal(await check(), '12');
  assert.deepEqual(outgoing.map(embed => [embed.title, embed.fields[0].value]), [
    ['⭐ AgentRun passed 1,300 GitHub stars', '1,303'],
    ['⭐ AgentRun passed 1,400 GitHub stars', '1,402'],
  ]);
});

test('a Discord timeout keeps the reservation and does not replay the announcement', async () => {
  let deployment;
  let posts = 0;
  const fetchImpl = async (url, request) => {
    if (url === repoUrl) return Response.json({ stargazers_count: 2010 });
    if (url.startsWith(`${repoUrl}/deployments?`)) return Response.json(deployment ? [deployment] : []);
    if (url === `${repoUrl}/deployments`) {
      deployment = { id: 123, payload: JSON.parse(request.body).payload };
      return Response.json(deployment, { status: 201 });
    }
    assert.equal(url, `${webhookUrl}?wait=true`);
    posts += 1;
    throw new Error('timeout waiting for Discord');
  };
  const check = () => notifyStars({ repository, sha: 'a'.repeat(40), token: 'test', webhookUrl, fetchImpl });
  await assert.rejects(check(), /delivery is unconfirmed/);
  assert.equal(deployment.payload.milestone, 2000);
  assert.equal(await check(), null);
  assert.equal(posts, 1);
});

test('a release card shows the first package breaking entry and still highlights root changes', () => {
  const entry = '- [`@parcha/agentrun-serve`](https://github.com/Parcha-ai/agentrun/blob/v0.1.0-beta.56/packages/serve/CHANGELOG.md): A server that serves others drops four harnesses by default.';
  const notes = `**Breaking, by package:**\n\n${entry}\n\n**Changes:**\n\n- New runner controls.\n\n## Install\n`;
  const embed = releaseEmbed({ tag, url: releaseUrl, notes });
  assert.match(embed.description, /What shipped\*\*\n\n• New runner controls\./);
  assert.deepEqual(embed.fields, [{
    name: 'Before you upgrade',
    value: '`@parcha/agentrun-serve`: A server that serves others drops four harnesses by default.',
  }]);
});

test('the generated package breaking list ends before an unheaded root changelog', () => {
  const version = tag.slice(1);
  const section = 'Runner improvements.\n\n- New runner controls.';
  const breaking = packageBreaking({
    packages: [{
      directory: 'serve',
      name: '@parcha/agentrun-serve',
      text: `## ${version}\n\n**Breaking:**\n\n- Server configuration has changed.`,
    }],
    root: `## ${version}\n\n${section}`,
    version, tag, repository,
  });
  const notes = releaseNotes({
    breaking, section, tag, repository,
    install: installLines({
      version, launcher: '0.4.42', python: '0.3.42', connector: '0.1.11',
      image: `ghcr.io/parcha-ai/agentrun-server:${tag}`, platforms: ['linux/amd64'], chart: 'oci://ghcr.io/parcha-ai/charts/agentrun',
    }),
  });
  const embed = releaseEmbed({ tag, url: releaseUrl, notes });
  assert.equal(embed.description, 'Runner improvements.\n\n**What shipped**\n\n• New runner controls.');
  assert.deepEqual(embed.fields, [
    { name: 'Before you upgrade', value: '`@parcha/agentrun-serve`: Server configuration has changed.' },
    { name: 'Install', value: `\`npx @parcha/agentrun@0.4.42\`\n[Full changelog and install options](${releaseUrl})` },
  ]);
});

test('a release card shows the root changelog breaking entry with its highlights', () => {
  const notes = '**Breaking:**\n\n- `MachineHost.exec` is optional.\n\n**Changes:**\n\n- New runner controls.\n\n## Install\n';
  const embed = releaseEmbed({ tag, url: releaseUrl, notes });
  assert.match(embed.description, /What shipped\*\*\n\n• New runner controls\./);
  assert.deepEqual(embed.fields, [{ name: 'Before you upgrade', value: '`MachineHost.exec` is optional.' }]);
});

test('a release card preserves the first paragraph and highlights of notes with no block heading', () => {
  const notes = 'New runner controls,\nnow on every runner.\n\n- A fix.\n\n## Install\n';
  assert.equal(releaseEmbed({ tag, url: releaseUrl, notes }).description, `New runner controls, now on every runner.\n\n**What shipped**\n\n• A fix.\n\n[Full changelog and install options](${releaseUrl})`);
});
