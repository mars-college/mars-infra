// Run with a built Mars MCP checkout and its environment. This process never
// starts Discord, touches the live auth database or uses the gateway signing key.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CharacterEngine } from '../dist/engine.js';
import { startCharacterMcpProxy } from '../dist/mcp-proxy.js';
import { connectMarsMcp } from '../dist/mcp.js';

const [checkout, memberId] = process.argv.slice(2);
if (!checkout || !/^\d{17,20}$/.test(memberId)) throw Error('Expected a Mars MCP checkout and fixture member ID.');
const load = name => import(pathToFileURL(resolve(checkout, `dist/${name}.js`)));
const { createApp } = await load('app');
const { hash, secret, now } = await load('auth-store');
const { loadAuthConfig } = await load('auth-config');
const config = loadAuthConfig(process.env.PUBLIC_URL);
const mounts = JSON.parse(process.env.MARS_MCP_MOUNTS);
mounts.upstreams = mounts.upstreams.filter(source => source.prefix === 'cuelight');
const key = generateKeyPairSync('ed25519');
const publicKey = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const token = secret();
const runtime = createApp({ ...config, databasePath: ':memory:', servicePrincipals: [] }, { mountsEnv: {
  MARS_MCP_MEMBER_GATEWAY: process.env.MARS_MCP_MEMBER_GATEWAY,
  MARS_GATEWAY_URL: process.env.MARS_GATEWAY_URL, MARS_GATEWAY_TOKEN: process.env.MARS_GATEWAY_TOKEN,
  MARS_MCP_MOUNTS: JSON.stringify(mounts),
  MARS_MCP_EVAL: JSON.stringify({ publicKey, memberId, expiresAt: now() + 90, tokenSha256: hash(token),
    screen: { url: 'https://example.invalid/not-used.mp4' } }),
} });
const home = mkdtempSync(join(tmpdir(), 'screen-turn-'));
const http = runtime.app.listen(0, '127.0.0.1');
let engine;
try {
  await once(http, 'listening');
  const url = `http://127.0.0.1:${http.address().port}/mcp`;
  const path = join(home, 'requester.pem');
  writeFileSync(path, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
  Object.assign(process.env, { MARS_CHARACTER_SCREEN_URL: url, MARS_CHARACTER_SCREEN_TOKEN: token,
    MARS_CHARACTER_REQUESTER_KEY: path });
  const tool = 'cuelight__list_nodes';
  engine = new CharacterEngine({ guild_id: config.discordGuildId, channels: [], context_root: home, state_root: home,
    characters: [{ id: 'qa', name: 'QA', role_id: '123', prompt: 'List screens.', context_files: [],
      allowed_member_roles: [], resources: [], mcp_tools: [tool] }], mcp: { url, token_env: 'MARS_CHARACTER_SCREEN_TOKEN' },
    max_queue: 1, claude_command: '', timeout_ms: 30000,
  }, {
    async run({ mcp }) {
      const proxy = await startCharacterMcpProxy(mcp);
      try {
        process.env.SCREEN_SMOKE_PROXY = proxy.token;
        const client = await connectMarsMcp({ url: proxy.url, tokenEnv: 'SCREEN_SMOKE_PROXY' });
        try {
          assert.deepEqual((await client.listTools()).tools.map(t => t.name), [tool]);
          const result = await client.callTool({ name: tool, arguments: {} });
          if (result.isError) throw Error('Screen listing failed');
          const { items } = JSON.parse(result.content[0].text);
          assert(items.every(item => typeof item.name === 'string'));
          return `Listed ${items.length} screen(s).`;
        } finally { await client.close(); }
      } finally { await proxy.close(); }
    },
  });
  const [reply] = await engine.handle({ id: '1', guildId: config.discordGuildId, channelId: '1', authorId: memberId,
    roleIds: [], content: '<@&123> List screens.', bot: false });
  const receipt = runtime.store.get('eval-operation', `${hash(publicKey)}:${tool}`);
  assert(receipt?.correlation);
  console.log(JSON.stringify({ tool, reply: reply.content, correlation: receipt.correlation, delivered: false }));
} finally {
  engine?.close();
  http.closeAllConnections();
  http.close();
  runtime.toolChanges?.close();
  runtime.store.close();
  rmSync(home, { recursive: true, force: true });
}
