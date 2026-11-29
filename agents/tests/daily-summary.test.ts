import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SummaryLedger, pacificDate, runDailySummary, summaryCutoff } from '../src/daily-summary.js';
import type { WebhookPayload } from '../src/discord.js';
import { OpenAiRunner } from '../src/openai.js';
import type { CharacterRun } from '../src/runner.js';

const date = '2026-11-28';
const settings = { time: '08:00', sourceChannels: ['222', '333'], destination: '444', character: {
  id: 'example-guide', name: 'Example Guide', avatar_url: 'https://example.org/guide.png',
  prompt: 'You are a practical community host. Use plain, direct language.',
} };
const updates = [
  { url: 'https://discord.com/channels/111/222/501', channel: 'workshop', authorName: 'Rae',
    timestamp: '2026-11-28T03:05:00Z', content: 'The lantern workshop is ready. We tested all twelve lanterns and put the spare batteries by the workbench.' },
  { url: 'https://discord.com/channels/111/333/502', channel: 'garden', authorName: 'Sol',
    timestamp: '2026-11-28T02:15:00Z', content: 'Still looking for one volunteer to bring a watering can to the seed swap. Reply here if you can.' },
];
const events = [{ title: 'Seed swap', start: '2026-11-28T14:00:00-08:00', end: '2026-11-28T15:00:00-08:00',
  allDay: false, location: 'Greenhouse' }];
const answer = JSON.stringify({ happened: [{ text: 'Twelve lanterns were tested, @everyone.', sources: [1] }],
  today: ['Seed swap at 2 PM in the Greenhouse.'], openAsks: [{ text: 'Bring a watering can, <@&12>.', sources: [2] }] });

type Options = { empty?: boolean; busy?: boolean; failDelivery?: boolean };
function fixture(t: TestContext, options: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mars-summary-'));
  const path = join(dir, 'daily-summary.sqlite');
  let ledger = new SummaryLedger(path);
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  const calls: Array<[string, Record<string, unknown>]> = [];
  const sends: Array<[string, WebhookPayload]> = [];
  const prompts: CharacterRun[] = [];
  const ports = {
    ledger,
    async mcp(name: string, args: Record<string, unknown>) {
      calls.push([name, args]);
      switch (name) {
        case 'discord_recent': return { messages: options.empty ? [] : options.busy
          ? Array.from({ length: 50 }, (_, i) => ({ ...updates[0], url: `https://discord.com/channels/111/222/${600 + i}`,
              content: `Message ${i} ${'🌱'.repeat(1200)}` })) : updates, truncated: !!options.busy };
        case 'calendar_events': return { calendars: [{ name: 'Community', events: options.empty ? [] : events, truncated: false }] };
        case 'files_write': return { name: args.name };
        default: throw new Error('Unexpected MCP call');
      }
    },
    runner: { async run(input: CharacterRun) { prompts.push(input); return answer; } },
    async send(channel: string, payload: WebhookPayload) {
      sends.push([channel, payload]);
      if (options.failDelivery) throw new Error('Simulated lost webhook response');
    },
  };
  return { ports, calls, sends, prompts, restart() { ledger.close(); ports.ledger = ledger = new SummaryLedger(path); } };
}

test('daily summary asks the runner for the exact Pacific day and preceding 24h, saves and posts one cited digest', async t => {
  const { ports, calls, sends, prompts } = fixture(t);
  assert.equal(await runDailySummary(date, settings, ports), 'posted');
  assert.deepEqual(calls.slice(0, 2), [
    ['discord_recent', { channels: ['222', '333'], since: '2026-11-27T16:00:00.000Z', before: '2026-11-28T16:00:00.000Z', limit: 50 }],
    ['calendar_events', { from: '2026-11-28', to: '2026-11-29' }],
  ]);
  assert.equal(prompts[0]?.characterId, 'example-guide');
  assert.equal(prompts[0]?.mcp, undefined);
  assert.deepEqual(JSON.parse(prompts[0]!.input).events[0], { calendar: 'Community', ...events[0] });
  assert.equal(sends.length, 1);
  const [channel, post] = sends[0]!;
  assert.equal(channel, settings.destination);
  assert.equal(post.username, settings.character.name);
  assert.equal(post.avatarURL, settings.character.avatar_url);
  assert.deepEqual(post.allowedMentions, { parse: [], users: [], roles: [], repliedUser: false });
  assert(!post.content.includes('@'));
  assert(post.content.includes('Seed swap'));
  for (const update of updates) assert(post.content.includes(update.url));
  assert.deepEqual(calls[2], ['files_write', { name: `daily-summary-${date}.md`, text: `${post.content}\n` }]);
});

test('an empty day invokes neither model nor webhook and creates no file', async t => {
  const { ports, calls, sends, prompts, restart } = fixture(t, { empty: true });
  assert.equal(await runDailySummary(date, settings, ports), 'empty');
  restart();
  assert.equal(await runDailySummary(date, settings, ports), 'already-run');
  assert.equal(calls.length, 2);
  assert.equal(sends.length, 0);
  assert.equal(prompts.length, 0);
});

test('rerunning a date, including from a concurrent caller or after restart, does not write or post twice', async t => {
  const { ports, calls, sends, restart } = fixture(t);
  const concurrent = await Promise.all([runDailySummary(date, settings, ports), runDailySummary(date, settings, ports)]);
  assert.deepEqual(concurrent.sort(), ['already-run', 'posted']);
  restart();
  assert.equal(await runDailySummary(date, settings, ports), 'already-run');
  assert.equal(calls.filter(([name]) => name === 'files_write').length, 1);
  assert.equal(sends.length, 1);
});

test('a lost webhook response is not retried after restart', async t => {
  const { ports, sends, restart } = fixture(t, { failDelivery: true });
  await assert.rejects(runDailySummary(date, settings, ports), /lost webhook response/);
  restart();
  assert.equal(await runDailySummary(date, settings, ports), 'already-run');
  assert.equal(sends.length, 1);
});

test('message count and serialized character budgets preserve calendar input and mark truncation', async t => {
  const { ports, calls, sends, prompts } = fixture(t, { busy: true });
  assert.equal(await runDailySummary(date, settings, ports), 'posted');
  const prompt = JSON.parse(prompts[0]!.input);
  assert.equal(calls[0]![1].limit, 50);
  assert(prompt.messages.length > 2 && prompt.messages.length < 50);
  assert(prompt.messages.every(({ text }: { text: string }) => text.length <= 600 && !/\p{Surrogate}/u.test(text)));
  assert(prompts[0]!.input.length <= 16_100);
  assert.equal(prompt.truncated, true);
  assert.equal(prompt.events[0].title, 'Seed swap');
  assert.match(sends[0]![1].content, /omitted or shortened/);
});

test('Pacific scheduling picks the first repeated minute and first available skipped minute', () => {
  assert.equal(new Date(summaryCutoff('2026-03-08', '02:30')).toISOString(), '2026-03-08T10:00:00.000Z');
  assert.equal(new Date(summaryCutoff('2026-11-01', '01:30')).toISOString(), '2026-11-01T08:30:00.000Z');
  assert.equal(pacificDate(Date.parse('2026-11-01T06:59:59Z')), '2026-10-31');
  assert.throws(() => summaryCutoff('2026-02-30', '08:00'));
});

const modelUrl = process.env.MARS_TEST_SUMMARY_MODEL_URL;
test('real local model summarizes a synthetic day through fake MCP and webhook', { skip: !modelUrl }, async t => {
  const { ports, sends } = fixture(t);
  const runner = new OpenAiRunner({ base_url: modelUrl!, model: 'mars-local' }, 60_000);
  t.after(() => runner.close());
  assert.equal(await runDailySummary(date, settings, { ...ports, runner }), 'posted');
  const digest = sends[0]![1].content;
  for (const update of updates) assert(digest.includes(update.url));
  assert.match(digest, /lantern/i);
  assert.match(digest, /seed swap/i);
  assert.match(digest, /watering can/i);
  assert(!digest.includes('@'));
  t.diagnostic(digest);
});
