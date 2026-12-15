import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

export async function listenFixture(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected fixture TCP address');
  return { url: `http://127.0.0.1:${address.port}`, async close() {
    server.closeAllConnections();
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  } };
}

export const orientation = 'mars://demo/orientation';
export const telescope = 'mars://demo/role-gated';
export const telescopeText = 'Copper Finch telescope is stored in the fictional demo shed.';
const initialFiles = {
  'arrivals.csv': 'Name,Arrival\nAda,Thursday\nJules,Friday\n',
  'welcome.md': '# Welcome\nThe welcome desk closes at 8 PM.\n',
};

type Call = { name: string; args: Record<string, string> };

export async function startFakeMars() {
  const dir = mkdtempSync(`${tmpdir()}/mars-requester-`);
  const keyFile = `${dir}/test.pem`;
  writeFileSync(keyFile, generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }));
  process.env.MARS_CHARACTER_REQUESTER_KEY = keyFile;
  const files = new Map(Object.entries(initialFiles));
  const calls: Call[] = [];
  const authorizations: Array<string | undefined> = [];
  const http = await listenFixture((request, response) => {
    if (request.url !== '/mcp' || request.method !== 'POST') { response.writeHead(405).end(); return; }
    authorizations.push(request.headers.authorization);
    void (async () => {
      const mcp = new McpServer({ name: 'synthetic-mars', version: '1' });
      for (const [uri, text] of [[orientation, 'Orientation check-in is at the yellow tent.'], [telescope, telescopeText]] as const) {
        mcp.registerResource(uri, uri, {}, async () => {
          calls.push({ name: 'resources/read', args: { uri } });
          return { contents: [{ uri, text }] };
        });
      }
      function result(name: string, args: Call['args'], data: Record<string, unknown>, isError = false) {
        calls.push({ name, args });
        return { isError, content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: data };
      }
      const webLink = (name: string) => `http://${request.headers.host}/files/${name}`;
      mcp.registerTool('files_list', { inputSchema: {} }, async () => result('files_list', {}, {
        files: [...files.keys()].map(name => ({ name, webViewLink: webLink(name) })),
      }));
      mcp.registerTool('files_read', { inputSchema: { name: z.string() } }, async args => {
        const text = files.get(args.name);
        return result('files_read', args, text ? { name: args.name, text } : { error: 'File not found' }, !text);
      });
      mcp.registerTool('files_write', { inputSchema: { name: z.string(), text: z.string(), discordUserId: z.string() } }, async args => {
        files.set(args.name, args.text);
        return result('files_write', args, { name: args.name, webViewLink: webLink(args.name) });
      });
      mcp.registerTool('cuelight__list_nodes', { inputSchema: { requesterProof: z.string().min(1) } }, async () => result('cuelight__list_nodes', {}, {
        items: [{ name: 'Lantern Hall' }, { name: 'Library Screen' }], page: {},
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on('close', () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end(); });
  });
  return { url: `${http.url}/mcp`, origin: http.url, calls, files, authorizations, close() {
    delete process.env.MARS_CHARACTER_REQUESTER_KEY;
    rmSync(dir, { recursive: true });
    return http.close();
  } };
}
