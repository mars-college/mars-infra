import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { REST } from 'discord.js';
import { z } from 'zod';
import { ClaudeRunner } from './claude.js';
import { loadConfig } from './config.js';
import { discordCredentials } from './discord.js';
import { SummaryLedger, nextDate, pacificDate, runDailySummary, summaryCutoff, summaryTime } from './daily-summary.js';
import { connectMarsMcp } from './mcp.js';
import { OpenAiRunner } from './openai.js';
import { ChannelWebhooks } from './webhooks.js';

const snowflake = z.string().regex(/^\d{1,22}$/);
const channelList = z.array(snowflake).min(1).max(20).refine(ids => ids.length === new Set(ids).size);

async function main(args: string[]): Promise<void> {
  if (args.length && (args.length !== 2 || args[0] !== '--date')) {
    throw new Error('Usage: node dist/start-summary.js [--date YYYY-MM-DD]');
  }
  const time = process.env.MARS_SUMMARY_TIME?.trim() || '08:00';
  if (!summaryTime.test(time)) throw new Error('MARS_SUMMARY_TIME must be HH:MM in Pacific time');
  const date = args[1];
  if (date !== undefined && summaryCutoff(date, time) > Date.now()) throw new Error('The requested summary time is in the future');
  let sourceChannels: string[];
  try { sourceChannels = channelList.parse(JSON.parse(process.env.MARS_SUMMARY_SOURCE_CHANNELS ?? '')); }
  catch { throw new Error('MARS_SUMMARY_SOURCE_CHANNELS must be a JSON array of 1 to 20 distinct channel ID strings'); }
  const configuredDestination = snowflake.safeParse(process.env.MARS_SUMMARY_DESTINATION_CHANNEL);
  if (!configuredDestination.success) throw new Error('MARS_SUMMARY_DESTINATION_CHANNEL must be a Discord channel ID');
  const destination = configuredDestination.data;
  const configPath = process.env.MARS_CHARACTERS_CONFIG;
  if (!configPath) throw new Error('MARS_CHARACTERS_CONFIG is required');
  const config = await loadConfig(configPath);
  const character = config.characters.find(item => item.id === process.env.MARS_SUMMARY_CHARACTER);
  if (!character || character.owner_discord_id) throw new Error('MARS_SUMMARY_CHARACTER must identify an organizer-owned character');
  if ((character.channel_ids && !character.channel_ids.includes(destination)) ||
      (config.channels.length && !config.channels.some(channel => channel.id === destination))) {
    throw new Error('The summary destination is not allowed for this character');
  }
  if (!config.mcp || !process.env.MARS_MCP_TOKEN?.trim()) throw new Error('The summary requires MCP and MARS_MCP_TOKEN');
  const access = { url: config.mcp.url, tokenEnv: 'MARS_MCP_TOKEN' };
  const credentials = discordCredentials({ ...config, channels: config.channels.filter(channel => channel.id === destination) });
  const state = process.env.MARS_SUMMARY_STATE_DIR ?? config.state_root;
  await mkdir(state, { recursive: true, mode: 0o700 });
  const info = await lstat(state);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error('The summary state directory must have mode 0700');
  const ledgerPath = join(state, 'daily-summary.sqlite');
  const ledger = new SummaryLedger(ledgerPath);
  const runner = character.runner === 'claude' ? new ClaudeRunner({ ...config, state_root: state })
    : new OpenAiRunner(character.openai ?? { base_url: 'http://local-model:8080/v1', model: 'mars-local' }, config.timeout_ms);
  // REST for hook discovery is read-before-create. Webhook execution itself is never retried after a transport failure.
  const hooks = new ChannelWebhooks(new REST({ version: '10', timeout: 10_000, retries: 0 }).setToken(credentials.token),
    config.guild_id, credentials.webhooks, { rest: { timeout: 10_000, retries: 0 } });
  const stop = new AbortController();
  const shutdown = () => { stop.abort(); runner.close?.(); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  try {
    await chmod(ledgerPath, 0o600);
    const run = async (day: string) => {
      let client: Promise<Client> | undefined;
      try {
        const result = await runDailySummary(day, { time, sourceChannels, destination, character }, {
          ledger, runner,
          async mcp(name, args) {
            client ??= connectMarsMcp(access, stop.signal);
            const result = await (await client).callTool({ name, arguments: args }, undefined, { signal: stop.signal, timeout: 10_000 });
            if (result.isError || !result.structuredContent) throw new Error('MCP summary tool failed');
            return result.structuredContent;
          },
          async send(channel, payload) {
            stop.signal.throwIfAborted();
            const hook = await hooks.get(channel);
            stop.signal.throwIfAborted();
            await hook.send(payload);
          },
        });
        console.log(`Daily summary ${day}: ${result}`);
      } catch {
        if (stop.signal.aborted) return;
        console.error(`Daily summary ${day}: failed; check private configuration and the delivery ledger before rerunning`);
        if (date !== undefined) process.exitCode = 1;
      } finally { if (client) await client.then(value => value.close(), () => {}).catch(() => {}); }
    };
    if (date !== undefined) await run(date);
    else {
      console.log(`Daily summary scheduled at ${time} Pacific time`);
      while (!stop.signal.aborted) {
        const today = pacificDate(Date.now());
        const cutoff = summaryCutoff(today, time);
        if (Date.now() < cutoff) {
          await sleep(cutoff - Date.now(), undefined, { signal: stop.signal });
          continue;
        }
        await run(today);
        if (stop.signal.aborted || today !== pacificDate(Date.now())) continue;
        await sleep(Math.max(0, summaryCutoff(nextDate(today), time) - Date.now()), undefined, { signal: stop.signal });
      }
    }
  } catch (error) { if (!stop.signal.aborted) throw error; }
  finally {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
    shutdown();
    hooks.close();
    ledger.close();
  }
}

void main(process.argv.slice(2)).catch(() => {
  console.error('Daily summary startup failed; check arguments, private configuration, credentials and state');
  process.exitCode = 1;
});
