import { Client, Events, GatewayIntentBits } from "discord.js";
import type { Message, Interaction } from "discord.js";
import type { GatewayConfig } from "./config.js";
import type { CharacterReply, IncomingMessage } from "./engine.js";
import type { CharacterRegistry } from "./registry.js";
import { ChannelWebhooks } from "./webhooks.js";

export interface GatewayMessage {
  id: string;
  guildId: string | null;
  channelId: string;
  parentChannelId?: string | null;
  authorId: string;
  authorName?: string;
  createdAt?: string;
  content: string;
  bot: boolean;
  webhookId?: string | null;
  replyMessageId?: string | null;
}

export interface WebhookPayload {
  content: string;
  username: string;
  avatarURL?: string;
  threadId?: string;
  allowedMentions: { parse: []; users: []; roles: []; repliedUser: false };
}

/** The only injectable boundary: gateway events, current membership, and webhook I/O. */
export interface DiscordTransport {
  onMessage(handler: (message: GatewayMessage) => void): () => void;
  onError(handler: () => void): () => void;
  onCharacterCommand?(handler: (command: { guildId: string | null; actorDiscordId: string; subcommand: string; id?: string; name?: string; description?: string; avatarUrl?: string }) => Promise<unknown>): () => void;
  login(token: string): Promise<void>;
  fetchRoleIds(guildId: string, authorId: string): Promise<string[]>;
  send(channelId: string, payload: WebhookPayload): Promise<{ id: string }>;
  close(): Promise<void>;
}

export interface DiscordCredentials {
  token: string;
  guildId: string;
  webhooks: ReadonlyMap<string, string>;
}

type ErrorCode = "credentials" | "configuration" | "startup" | "member" | "engine" | "delivery" | "gateway" | "shutdown";

/** Never retain raw SDK exceptions: they can include URLs, tokens, or message bodies. */
export class DiscordGatewayError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "DiscordGatewayError";
  }
}

export function discordCredentials(config: GatewayConfig, env: NodeJS.ProcessEnv = process.env): DiscordCredentials {
  const names = [config.bot_token_env, ...config.channels.map((channel) => channel.webhook_env)];
  if (names.some((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name))) {
    throw new DiscordGatewayError("configuration", "Invalid credential environment variable name");
  }
  const missing = [...new Set(names.filter((name) => !env[name]?.trim()))];
  if (missing.length) {
    throw new DiscordGatewayError("credentials", `Missing environment variables: ${missing.join(", ")}`);
  }
  const webhooks = new Map<string, string>();
  for (const channel of config.channels) {
    const value = env[channel.webhook_env]!.trim();
    let valid = false;
    try {
      const url = new URL(value);
      valid = url.protocol === "https:" && ["discord.com", "discordapp.com"].includes(url.hostname)
        && !url.port && !url.username && !url.password && !url.search && !url.hash
        && /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
    } catch { /* Report only the environment variable name below. */ }
    if (!valid) {
      throw new DiscordGatewayError("configuration", `Invalid Discord webhook environment variable: ${channel.webhook_env}`);
    }
    webhooks.set(channel.id, value);
  }
  return { token: env[config.bot_token_env]!.trim(), guildId: config.guild_id, webhooks };
}

/** Shared bot transport; character administration uses the same authenticated app. */
export function createDiscordTransport(credentials: DiscordCredentials, sharedWebhooks?: ChannelWebhooks): DiscordTransport {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
  const webhooks = sharedWebhooks ?? new ChannelWebhooks(client.rest, credentials.guildId, credentials.webhooks);
  return {
    onCharacterCommand(handler) {
      const listener = async (interaction: Interaction) => {
        if (!interaction.isChatInputCommand() || interaction.commandName !== "character" || interaction.guildId !== credentials.guildId) return;
        try {
          await interaction.deferReply({ flags: 64 });
          const value = await handler({ guildId: interaction.guildId, actorDiscordId: interaction.user.id,
            subcommand: interaction.options.getSubcommand(),
            id: interaction.options.getString("id") ?? undefined,
            name: interaction.options.getString("name") ?? undefined,
            description: interaction.options.getString("description") ?? undefined,
            avatarUrl: interaction.options.getString("avatar_url") ?? undefined });
          await interaction.editReply({ content: JSON.stringify(value).slice(0, 1900), allowedMentions: { parse: [] } });
        } catch (error) {
          const content = error instanceof Error && ["not_owner", "not_found", "invalid"].includes(error.message) ? error.message : "Character command failed";
          if (interaction.deferred) await interaction.editReply({ content }).catch(() => {});
          else await interaction.reply({ content, flags: 64 }).catch(() => {});
        }
      };
      client.on(Events.InteractionCreate, listener);
      return () => { client.off(Events.InteractionCreate, listener); };
    },
    onMessage(handler) {
      const listener = (message: Message) => {
        handler({
          id: message.id,
          guildId: message.guildId,
          channelId: message.channelId,
          parentChannelId: message.channel.isThread() ? message.channel.parentId : undefined,
          authorId: message.author.id,
          authorName: message.author.username,
          createdAt: message.createdAt.toISOString(),
          content: message.content,
          bot: message.author.bot,
          webhookId: message.webhookId,
          replyMessageId: message.reference?.messageId,
        });
      };
      client.on(Events.MessageCreate, listener);
      return () => { client.off(Events.MessageCreate, listener); };
    },
    onError(handler) {
      const listener = () => { handler(); };
      client.on(Events.Error, listener);
      client.on(Events.ShardError, listener);
      return () => {
        client.off(Events.Error, listener);
        client.off(Events.ShardError, listener);
      };
    },
    async login(token) { await client.login(token); },
    async fetchRoleIds(guildId, authorId) {
      const guild = await client.guilds.fetch(guildId);
      // force bypasses the member cache; a role removed since the event must not authorize a turn.
      const member = await guild.members.fetch({ user: authorId, force: true });
      return [...member.roles.cache.keys()];
    },
    async send(channelId, payload) {
      const webhook = await webhooks.get(channelId);
      const message = await webhook.send(payload);
      return { id: message.id };
    },
    async close() {
      if (!sharedWebhooks) webhooks.close();
      await client.destroy();
    },
  };
}

/** Split UTF-16 lengths conservatively without bisecting surrogate pairs. */
export function discordChunks(content: string): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < content.length) {
    let end = Math.min(offset + 2000, content.length);
    if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]!)) end--;
    const chunk = content.slice(offset, end);
    if (chunk.trim()) chunks.push(chunk);
    offset = end;
  }
  return chunks;
}

interface ReplyAttribution { characterId: string; channelId: string; threadId?: string }

export interface DiscordGateway {
  /** Also used by deterministic local fixtures; it applies all production authorization boundaries. */
  handle(message: GatewayMessage): Promise<void>;
  close(): Promise<void>;
}

export interface DiscordOptions {
  env?: NodeJS.ProcessEnv;
  transportFactory?: (credentials: DiscordCredentials) => DiscordTransport;
  onError?: (error: DiscordGatewayError) => void;
  maxReplyMappings?: number;
  registry?: CharacterRegistry;
  webhooks?: ChannelWebhooks;
}

export async function startDiscord(
  config: GatewayConfig,
  engine: { handle(message: IncomingMessage): Promise<CharacterReply[]> },
  options: DiscordOptions = {},
): Promise<DiscordGateway> {
  // Always preflight before constructing a transport, including when a fixture supplies the factory.
  const credentials = discordCredentials(config, options.env);
  const maxMappings = options.maxReplyMappings ?? 1000;
  if (!Number.isSafeInteger(maxMappings) || maxMappings < 1) {
    throw new DiscordGatewayError("configuration", "Invalid Discord reply mapping capacity");
  }
  const report = (code: ErrorCode, message: string) => {
    try { options.onError?.(new DiscordGatewayError(code, message)); } catch { /* A logger cannot fail a turn. */ }
  };
  let transport: DiscordTransport;
  try { transport = options.transportFactory ? options.transportFactory(credentials) : createDiscordTransport(credentials, options.webhooks); }
  catch { throw new DiscordGatewayError("startup", "Discord transport initialization failed"); }
  const channels = new Set(config.channels.map((channel) => channel.id));
  const characters = new Set(config.characters.map((character) => character.id));
  const replies = new Map<string, ReplyAttribution>();
  const pending = new Set<Promise<void>>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const processMessage = async (message: GatewayMessage) => {
    if (closing || message.bot || message.webhookId || message.guildId !== config.guild_id) return;
    const threadId = message.parentChannelId ? message.channelId : undefined;
    const channelId = message.parentChannelId ?? message.channelId;
    if (channels.size && !channels.has(channelId)) return;
    const attribution = message.replyMessageId ? replies.get(message.replyMessageId) : undefined;
    const replyCharacterId = attribution?.channelId === channelId && attribution.threadId === threadId
      ? attribution.characterId : message.replyMessageId ? options.registry?.replyCharacter(message.replyMessageId, message.channelId) : undefined;
    if (!channels.size && !replyCharacterId) {
      const mentioned = new Set([...message.content.matchAll(/<@&(\d+)>/g)].map(match => match[1]));
      if (!mentioned.size || !config.characters.some(character => mentioned.has(character.role_id))) return;
    }
    let roleIds: string[];
    try { roleIds = await transport.fetchRoleIds(message.guildId, message.authorId); }
    catch { report("member", "Discord current membership unavailable"); return; }
    let generated: CharacterReply[];
    options.registry?.receive({ id: message.id, guildId: message.guildId, channelId, authorId: message.authorId,
      authorName: message.authorName, createdAt: message.createdAt, content: message.content, roleIds,
      bot: false, replyCharacterId });
    try {
      generated = await engine.handle({
        id: message.id,
        guildId: message.guildId,
        channelId,
        authorId: message.authorId,
        ...(message.authorName !== undefined ? { authorName: message.authorName } : {}),
        ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
        content: message.content,
        roleIds,
        bot: false,
        webhookId: message.webhookId,
        replyCharacterId,
        threadId,
      });
    } catch { report("engine", "Character turn failed"); return; }
    for (const reply of generated) {
      if (!characters.has(reply.characterId)) {
        report("delivery", "Unknown character reply rejected");
        continue;
      }
      for (const content of discordChunks(reply.content)) {
        try {
          const sent = await transport.send(channelId, {
            content,
            username: reply.name,
            avatarURL: reply.avatarUrl,
            threadId,
            allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
          });
          replies.set(sent.id, { characterId: reply.characterId, channelId, threadId });
          options.registry?.recordReply(sent.id, reply.characterId, threadId ?? channelId);
          if (replies.size > maxMappings) replies.delete(replies.keys().next().value!);
        } catch { report("delivery", "Discord character delivery failed"); return; }
      }
    }
  };
  const handle = (message: GatewayMessage): Promise<void> => {
    const turn = processMessage(message).catch(() => { report("gateway", "Discord message handling failed"); });
    pending.add(turn);
    void turn.finally(() => { pending.delete(turn); });
    return turn;
  };
  let removeMessage = () => {};
  let removeError = () => {};
  let removeCommands = () => {};
  const close = (): Promise<void> => {
    if (!closePromise) {
      closing = true;
      removeMessage();
      removeCommands();
      closePromise = (async () => {
        await Promise.all([...pending]);
        try { await transport.close(); } catch { report("shutdown", "Discord shutdown failed"); }
        removeError();
        replies.clear();
      })();
    }
    return closePromise;
  };
  try {
    removeError = transport.onError(() => { report("gateway", "Discord gateway error"); });
    removeMessage = transport.onMessage((message) => { void handle(message); });
    if (options.registry && transport.onCharacterCommand) removeCommands = transport.onCharacterCommand(command => options.registry!.command(command));
    await transport.login(credentials.token);
  } catch {
    await close();
    throw new DiscordGatewayError("startup", "Discord gateway startup failed");
  }
  return { handle, close };
}
