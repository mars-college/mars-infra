import type { CharacterMcpAccess } from './mcp.js';

export interface CharacterRun {
  characterId: string;
  systemPrompt: string;
  input: string;
  mcp?: CharacterMcpAccess;
  responseSchema?: { name: string; schema: Record<string, unknown> };
}

export interface CharacterRunner {
  run(input: CharacterRun): Promise<string>;
  close?(): void;
}

export function finalizeRunnerReply(reply: string, changedFileLinks?: Map<string, string>, failure?: unknown): string {
  const links = new Set(changedFileLinks?.values());
  if (failure && !links.size) throw failure;
  if (!reply) reply = 'Updated Mars files.';
  const missingLinks = [...links].filter(link => !reply.includes(link));
  return missingLinks.length ? `${reply}\n\n${missingLinks.map(link => `<${link}>`).join('\n')}` : reply;
}
