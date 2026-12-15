import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse, stringify } from 'yaml';
import { loadConfig } from '../src/config.js';
import { CharacterEngine } from '../src/engine.js';
import { OpenAiRunner } from '../src/openai.js';
import { listenFixture, startFakeMars } from './fixtures/model-mcp.js';

const run = { characterId: 'chiba', systemPrompt: 'Use the supplied Mars tools.', input: 'Which displays are available?' };
const baseConfig = new URL('../config/example.yaml', import.meta.url).pathname;
const prefixed = (name: string) => `mcp__mars__${name}`;

interface RequestBody {
  messages: Array<{ role: string; content: string; tool_call_id?: string }>;
  model: string;
  tools?: Array<{ type: string; function: { name: string; parameters: { type: string } } }>;
}

function modelAnswer(content: string) {
  return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] };
}

function toolAnswer(name: string, args = {}, id = 'call-1') {
  return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
    tool_calls: [{ id, type: 'function', function: { name: prefixed(name), arguments: JSON.stringify(args) } }],
  } }] };
}

async function endpoint(t: TestContext, respond: (request: RequestBody, count: number) => unknown) {
  const requests: RequestBody[] = [];
  const http = await listenFixture((request, response) => {
    void (async () => {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, undefined);
      request.setEncoding('utf8');
      let body = '';
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body) as RequestBody;
      requests.push(parsed);
      const result = respond(parsed, requests.length);
      if (result !== undefined) response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    })().catch(error => {
      // Record malformed requests even if the caller is testing error handling.
      t.diagnostic(String(error));
      response.writeHead(500).end();
    });
  });
  t.after(http.close);
  const config = { base_url: `${http.url}/v1/`, model: 'test-model' };
  return { config, requests };
}

function runner(t: TestContext, config: { base_url: string; model: string }, timeout = 2_000) {
  const value = new OpenAiRunner(config, timeout);
  t.after(() => value.close());
  return value;
}

async function mars(t: TestContext) {
  const value = await startFakeMars();
  t.after(value.close);
  return value;
}

test('OpenAI calls only scoped tools through Mars MCP and uses the correlated result', async t => {
  const upstream = await mars(t);
  const model = await endpoint(t, (request, count) => {
    assert.equal(request.model, 'test-model');
    assert.deepEqual(request.tools?.map(tool => tool.function.name), [prefixed('cuelight__list_nodes')]);
    assert.equal(request.tools?.[0]?.function.parameters.type, 'object');
    if (count === 1) return toolAnswer('cuelight__list_nodes');
    const result = request.messages.at(-1);
    assert.equal(result?.role, 'tool');
    assert.equal(result?.tool_call_id, 'call-1');
    assert.match(result!.content, /Lantern Hall/);
    return modelAnswer('Lantern Hall and Library Screen.');
  });
  process.env.MARS_FAKE_OPENAI_MCP_TOKEN = 'synthetic-upstream-only';
  t.after(() => { delete process.env.MARS_FAKE_OPENAI_MCP_TOKEN; });
  assert.equal(await runner(t, model.config).run({ ...run, mcp: {
    url: upstream.url, tools: ['cuelight__list_nodes'], resources: [], tokenEnv: 'MARS_FAKE_OPENAI_MCP_TOKEN', discordUserId: '123456789012345678',
  } }), 'Lantern Hall and Library Screen.');
  assert.deepEqual(upstream.calls, [{ name: 'cuelight__list_nodes', args: {} }]);
  assert.ok(upstream.authorizations.every(value => value === 'Bearer synthetic-upstream-only'));
  assert.doesNotMatch(JSON.stringify(model.requests), /synthetic-upstream-only|127\.0\.0\.1/);
});

test('OpenAI refuses an unlisted tool without touching upstream', async t => {
  const upstream = await mars(t);
  const model = await endpoint(t, (request, count) => {
    if (count === 1) return toolAnswer('files_write', { name: 'welcome.md', text: 'overwrite' });
    assert.deepEqual(JSON.parse(request.messages.at(-1)!.content), {
      isError: true, content: [{ type: 'text', text: 'Character access denied' }],
    });
    return modelAnswer('I cannot write files.');
  });
  assert.equal(await runner(t, model.config).run({ ...run, mcp: {
    url: upstream.url, tools: ['cuelight__list_nodes'], resources: [], discordUserId: '400',
  } }), 'I cannot write files.');
  assert.deepEqual(upstream.calls, []);
  assert.notEqual(upstream.files.get('welcome.md'), 'overwrite');
});

test('OpenAI stops after eight model turns and does not execute tools on the last turn', async t => {
  const upstream = await mars(t);
  const model = await endpoint(t, (_request, count) => toolAnswer('cuelight__list_nodes', {}, `call-${count}`));
  await assert.rejects(runner(t, model.config).run({ ...run, mcp: {
    url: upstream.url, tools: ['cuelight__list_nodes'], resources: [], discordUserId: '123456789012345678',
  } }), /OpenAI turn limit reached/);
  assert.equal(model.requests.length, 8);
  assert.equal(upstream.calls.length, 7);
});

test('OpenAI does not await or retry a stalled completion past the run deadline', async t => {
  const model = await endpoint(t, () => undefined);
  await assert.rejects(runner(t, model.config, 300).run(run), /OpenAI run timed out/);
  assert.equal(model.requests.length, 1);
});

test('OpenAI applies its run deadline to stalled MCP initialization too', async t => {
  const mcp = await listenFixture((_request, _response) => {});
  t.after(mcp.close);
  const model = await endpoint(t, () => modelAnswer('not reached'));
  await assert.rejects(runner(t, model.config, 100).run({ ...run, mcp: {
    url: `${mcp.url}/mcp`, tools: ['cuelight__list_nodes'], resources: [],
  } }), /OpenAI run timed out/);
  assert.equal(model.requests.length, 0);
});

test('OpenAI rejects a response over the output cap', async t => {
  const model = await endpoint(t, () => modelAnswer('x'.repeat(256 * 1024)));
  await assert.rejects(runner(t, model.config).run(run), /OpenAI output exceeded its limit/);
});

test('character config selects OpenAI without changing the default Claude lane or admitting bot loops', async t => {
  const model = await endpoint(t, request => {
    assert.equal(request.tools, undefined);
    assert.match(request.messages[0]!.content, /You are Chiba/);
    return modelAnswer('Local Chiba response');
  });
  const dir = await mkdtemp(join(tmpdir(), 'mars-openai-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const yaml = parse(await readFile(baseConfig, 'utf8'));
  yaml.context_root = new URL('../examples/context', import.meta.url).pathname;
  yaml.state_root = dir;
  yaml.claude_command = new URL('./fixtures/claude.mjs', import.meta.url).pathname;
  Object.assign(yaml.characters[0], { runner: 'openai', openai: model.config });
  const path = join(dir, 'characters.yaml');
  await writeFile(path, stringify(yaml));
  const engine = new CharacterEngine(await loadConfig(path));
  t.after(() => engine.close());
  const msg = { id: '1', guildId: '100', channelId: '200', authorId: '400', roleIds: [], bot: false };
  assert.equal((await engine.handle({ ...msg, content: '<@&301> Hello' }))[0]?.content, 'Local Chiba response');
  assert.match((await engine.handle({ ...msg, id: '2', content: '<@&302> Where do plates go?' }))[0]!.content, /blue shelf/);
  assert.deepEqual(await engine.handle({ ...msg, id: '3', content: '<@&301> Hello', bot: true }), []);
  assert.equal(model.requests.length, 1);

  for (const choice of [{ runner: 'openai', openai: undefined }, { runner: 'claude', openai: model.config },
    { runner: 'openai', openai: { ...model.config, base_url: 'http://operator:private@example.org/v1' } }]) {
    Object.assign(yaml.characters[0], choice);
    await writeFile(path, stringify(yaml));
    await assert.rejects(loadConfig(path), /Invalid character configuration/);
  }
});
