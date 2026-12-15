import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import type { OpenAiConfig } from './config.js';
import { startCharacterMcpProxy, type CharacterMcpProxy } from './mcp-proxy.js';
import { finalizeRunnerReply, type CharacterRun, type CharacterRunner } from './runner.js';

const maxBytes = 256 * 1024;
const maxTurnsWithTools = 8;
const maxToolCalls = 8;
const prefix = 'mcp__mars__';
const toolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.object({ name: z.string().min(1), arguments: z.string() }),
});
const completionSchema = z.object({ choices: z.tuple([z.object({
  finish_reason: z.string(),
  message: z.object({
    role: z.literal('assistant'),
    content: z.string().nullish(),
    reasoning_content: z.string().nullish(),
    tool_calls: z.array(toolCallSchema).max(maxToolCalls).nullish(),
  }),
})]) });
type ToolCall = z.infer<typeof toolCallSchema>;
type Message = { role: 'system' | 'user'; content: string } |
  { role: 'assistant'; content: string | null; tool_calls: ToolCall[]; reasoning_content?: string } |
  { role: 'tool'; tool_call_id: string; content: string };

export class OpenAiRunner implements CharacterRunner {
  readonly #stop = new AbortController();
  readonly #endpoint: URL;

  constructor(private readonly config: OpenAiConfig, private readonly timeoutMs: number) {
    this.#endpoint = new URL(`${config.base_url.replace(/\/+$/, '')}/chat/completions`);
  }

  close(): void { this.#stop.abort(); }

  async run(input: CharacterRun): Promise<string> {
    if (this.#stop.signal.aborted) throw new Error('OpenAI runner is closed');
    const signal = AbortSignal.any([this.#stop.signal, AbortSignal.timeout(this.timeoutMs)]);
    let proxy: CharacterMcpProxy | undefined;
    let client: Client | undefined;
    let reply = '';
    let failure: unknown;
    try {
      if (input.mcp?.tools.length) {
        proxy = await startCharacterMcpProxy(input.mcp, signal);
        client = new Client({ name: 'mars-openai-runner', version: '0.1.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(proxy.url), {
          requestInit: { headers: { Authorization: `Bearer ${proxy.token}` } },
          fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: init?.signal
            ? AbortSignal.any([signal, init.signal]) : signal }),
        }));
      }
      const listed = client ? (await client.listTools(undefined, { signal })).tools : [];
      const tools = listed.map(tool => ({ type: 'function', function: {
        name: `${prefix}${tool.name}`, description: tool.description, parameters: tool.inputSchema,
      } }));
      const allowed = new Map(listed.map(tool => [`${prefix}${tool.name}`, tool.name]));
      const messages: Message[] = [{ role: 'system', content: input.systemPrompt }, { role: 'user', content: input.input }];
      const maxTurns = tools.length > 0 ? maxTurnsWithTools : 1;
      let remainingBytes = maxBytes;
      let remainingCalls = maxToolCalls;
      for (let turn = 1; turn <= maxTurns; turn++) {
        const response = await fetch(this.#endpoint, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: this.config.model, messages, stream: false, max_completion_tokens: 2048,
            ...(input.responseSchema ? { response_format: { type: 'json_schema', json_schema: input.responseSchema } } : {}),
            ...(tools.length > 0 ? { tools } : {}) }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`OpenAI completion failed (HTTP ${response.status})`);
        }
        const bytes = await readOutput(response, remainingBytes);
        remainingBytes -= bytes.byteLength;
        const { message, finish_reason: finished } = parseCompletion(bytes);
        const calls = message.tool_calls;
        if (!calls?.length) {
          if (finished !== 'stop' || !message.content?.trim()) throw new Error('OpenAI did not return a successful text result');
          reply = message.content.trim();
          break;
        }
        if (!client || turn === maxTurns) throw new Error('OpenAI turn limit reached');
        if (finished !== 'tool_calls' || calls.length > remainingCalls || new Set(calls.map(call => call.id)).size !== calls.length) {
          throw new Error('OpenAI returned invalid or excessive tool calls');
        }
        remainingCalls -= calls.length;
        messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls,
          ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}) });
        for (const call of calls) {
          signal.throwIfAborted();
          messages.push({ role: 'tool', tool_call_id: call.id, content: await callTool(client, allowed, call, signal) });
        }
      }
    } catch (error) {
      failure = this.#stop.signal.aborted ? new Error('OpenAI runner is closed') :
        signal.aborted ? new Error('OpenAI run timed out') : error;
    } finally {
      try { await client?.close(); }
      finally { await proxy?.close(); }
    }
    return finalizeRunnerReply(reply, proxy?.changedFileLinks, failure);
  }
}

async function readOutput(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('OpenAI returned an invalid completion');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > limit) throw new Error('OpenAI output exceeded its limit');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
}

function parseCompletion(bytes: Buffer) {
  try {
    return completionSchema.parse(JSON.parse(bytes.toString('utf8'))).choices[0];
  } catch { throw new Error('OpenAI returned an invalid completion'); }
}

function toolError(message: string): string {
  return JSON.stringify({ isError: true, content: [{ type: 'text', text: message }] });
}

async function callTool(client: Client, allowed: ReadonlyMap<string, string>, call: ToolCall, signal: AbortSignal): Promise<string> {
  const name = allowed.get(call.function.name);
  if (!name) return toolError('Character access denied');
  let args: unknown;
  try { args = JSON.parse(call.function.arguments); } catch { return toolError('Invalid tool arguments'); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return toolError('Invalid tool arguments');
  try {
    const result = await client.callTool({ name, arguments: args as Record<string, unknown> }, undefined,
      { signal, timeout: name === 'cuelight__play' ? 260_000 : 10_000 });
    const text = JSON.stringify(result);
    return Buffer.byteLength(text) <= maxBytes ? text : toolError('Mars tool result exceeded its limit');
  } catch {
    signal.throwIfAborted();
    return toolError('Mars tool refused or unavailable');
  }
}
