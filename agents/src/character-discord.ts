import { DiscordAPIError, REST, Routes } from 'discord.js';
import type { GatewayConfig } from './config.js';
import type { CharacterDiscord } from './registry.js';
import { discordChunks, type DiscordCredentials } from './discord.js';
import { ChannelWebhooks } from './webhooks.js';

export function characterDiscord(config: GatewayConfig, credentials: DiscordCredentials): CharacterDiscord & {
  webhooks: ChannelWebhooks; close(): void; installed(): Promise<boolean>;
} {
  const rest = new REST({ version: '10' }).setToken(credentials.token);
  const webhooks = new ChannelWebhooks(rest, config.guild_id, credentials.webhooks);
  return {
    webhooks,
    async installed() {
      try { await rest.get(Routes.guild(config.guild_id)); return true; }
      catch (error) {
        if (error instanceof DiscordAPIError && (error.status === 403 || error.status === 404)) return false;
        throw error;
      }
    },
    async createRole(name) {
      const role = await rest.post(Routes.guildRoles(config.guild_id), { body: { name, permissions: '0', mentionable: true } }) as { id: string };
      return role.id;
    },
    async editRole(id, name) { await rest.patch(Routes.guildRole(config.guild_id, id), { body: { name, permissions: '0', mentionable: true } }); },
    async deleteRole(id) { await rest.delete(Routes.guildRole(config.guild_id, id)); },
    async memberRoles(actorDiscordId) {
      try {
        const member = await rest.get(Routes.guildMember(config.guild_id, actorDiscordId)) as { roles: string[]; pending?: boolean };
        return member.pending ? [] : member.roles;
      } catch (error) {
        if (error instanceof DiscordAPIError && error.status === 404) return [];
        throw error;
      }
    },
    async send(character, channelId, content, replyToMessageId) {
      const webhook = await webhooks.get(channelId);
      const text = replyToMessageId ? `${content}\n\n↪ https://discord.com/channels/${config.guild_id}/${channelId}/${replyToMessageId}` : content;
      const messageIds: string[] = [];
      for (const chunk of discordChunks(text)) {
        const sent = await webhook.send({ content: chunk, username: character.name, avatarURL: character.avatarUrl ?? undefined,
          allowedMentions: { parse: [], users: [], roles: [], repliedUser: false } });
        messageIds.push(sent.id);
      }
      return { id: messageIds.at(-1)!, messageIds };
    },
    close() { webhooks.close(); },
  };
}
