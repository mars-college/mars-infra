import { ChannelType, REST, Routes, WebhookClient, WebhookType } from 'discord.js';
import type { WebhookClientOptions } from 'discord.js';

interface Hook { id: string; type: number; name: string; token?: string; user?: { id: string } }
const NAME = 'Mars characters';

/** Shared by hosted replies and owner sends. Reuse bot-owned hooks after restart. */
export class ChannelWebhooks {
  #hooks = new Map<string, Promise<WebhookClient>>();
  #botId?: Promise<string>;

  constructor(private readonly rest: REST, private readonly guildId: string, private readonly urls: ReadonlyMap<string, string>,
    private readonly options?: WebhookClientOptions) {}

  get(channelId: string): Promise<WebhookClient> {
    let hook = this.#hooks.get(channelId);
    if (hook) return hook;
    hook = this.#open(channelId).catch(error => {
      this.#hooks.delete(channelId);
      throw error;
    });
    this.#hooks.set(channelId, hook);
    return hook;
  }

  async #open(channelId: string): Promise<WebhookClient> {
    const url = this.urls.get(channelId);
    if (url) return new WebhookClient({ url }, this.options);
    if (this.urls.size) throw new Error('Channel webhook unavailable');
    const channel = await this.rest.get(Routes.channel(channelId)) as { guild_id?: string; type: number };
    if (channel.guild_id !== this.guildId || ![ChannelType.GuildText, ChannelType.GuildAnnouncement,
      ChannelType.GuildForum, ChannelType.GuildMedia, ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type)) {
      throw new Error('Channel webhook unavailable');
    }
    this.#botId ??= (this.rest.get(Routes.user()) as Promise<{ id: string }>).then(user => user.id).catch(error => {
      this.#botId = undefined;
      throw error;
    });
    const bot = await this.#botId;
    const existing = await this.rest.get(Routes.channelWebhooks(channelId)) as Hook[];
    const hook = existing.find(value => value.type === WebhookType.Incoming && value.name === NAME && value.user?.id === bot && value.token)
      ?? await this.rest.post(Routes.channelWebhooks(channelId), { body: { name: NAME } }) as Hook;
    if (!hook.token) throw new Error('Channel webhook unavailable');
    return new WebhookClient({ id: hook.id, token: hook.token }, this.options);
  }

  close(): void {
    for (const hook of this.#hooks.values()) void hook.then(client => client.destroy(), () => {});
    this.#hooks.clear();
  }
}
