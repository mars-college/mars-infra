# Optional MCP sources

These sources run in the same MCP container on the VPS and homelab; there are no extra public listeners. Put source secrets and options in `$MARS_CONFIG_DIR/sources.env` (mode `0600`, raw env format), and source entries in the private resource catalog. Keep the role allowlists explicit. Restart with the target's `compose up -d --wait mars-mcp mars-agents` after config changes. `mars-agents` is included because it shares MCP's network namespace.

| Source | Configuration |
|---|---|
| Drive and Sheets | Set `MARS_GOOGLE_SERVICE_ACCOUNT_JSON` to compact service-account JSON and grant that account Viewer access to the selected files. Add `google: {fileId, kind}` to each catalog entry. |
| Google Calendar | Set a private env key such as `MARS_CALENDAR_ICS_URL` to the ICS subscription URL (no Google Cloud project). Add `kind: calendar` and `icsUrlEnv: MARS_CALENDAR_ICS_URL` to the catalog entry. |
| Discord archive and search | Set `DISCORD_BOT_TOKEN` and `MARS_DISCORD_ARCHIVE_PATH=/state/discord.sqlite`. Use the deployed MCP `DISCORD_GUILD_ID` and make sure the bot can read only the intended channels. Optional `MARS_DISCORD_PUBLIC_CHANNELS` and `MARS_DISCORD_EXCLUDED_CHANNELS` are JSON arrays of Discord channel ID strings. `MARS_DISCORD_POLL_SECONDS` defaults to 60. Back up the index with the MCP volume. Search results are filtered to channels the authenticated member can see; don't enable the index on an unrelated guild. |

Use an MCP revision that includes the sources you enable. Verify allowed and denied reads with real Discord members before using the sources in production.

## Daily summary

The `daily-summary` Compose profile runs one scheduler, independent of the interactive gateway. It has no listener and can be stopped or backfilled without restarting Discord ingress. Its persistent `summary_state` volume holds the delivery ledger; keep it with backups and reuse it when replacing the container.

Use an MCP revision with `discord_recent`. Set up Discord archive and calendar first. List the approved source channels in `MARS_DISCORD_PUBLIC_CHANNELS` and grant the calendar role to the existing `mars-agents` service principal. A channel not visible to that principal contributes no messages. Putting a channel on the public list allows **all** configured service principals to read its archive. Approve the destination and shared-files audience for all selected Discord and calendar content.

Create `$MARS_CONFIG_DIR/summary.env` (mode `0600`, raw env format):

```dotenv
MARS_SUMMARY_TIME=08:00
MARS_SUMMARY_SOURCE_CHANNELS=["123456789012345678","234567890123456789"]
MARS_SUMMARY_DESTINATION_CHANNEL=345678901234567890
MARS_SUMMARY_CHARACTER=example-guide
```

Also set `MARS_MCP_TOKEN` to the existing `mars-agents` service bearer and `DISCORD_BOT_TOKEN` (or the character config's `bot_token_env`) to the existing bot token in that file. The destination must be allowed by the organizer-owned character in `discord/characters.yaml`. For an explicitly configured channel, the stack also reads `discord/webhooks.env`; otherwise the bot needs Manage Webhooks in the destination so the job can find or create the character webhook.

The job uses the character's configured runner, or `http://local-model:8080/v1` with `mars-local` if no runner is specified. For the local default, include the model overlay and start the `local-model` profile first. On a VPS use an explicitly configured OpenAI-compatible endpoint that supports JSON Schema responses, or an explicit `runner: claude` with its subscription credential in `summary.env`. The model receives only bounded source data, without tools or credentials.

Use your target's Compose command with the relevant overlays and private env file. For example, after bringing up the stack and waiting for the model:

```sh
docker compose --env-file /etc/mars/stack.env -f deploy/compose.yaml -f deploy/compose.model.yaml \
  --profile local-model up -d --wait local-model
docker compose --env-file /etc/mars/stack.env -f deploy/compose.yaml -f deploy/compose.model.yaml \
  --profile daily-summary up -d --build daily-summary
```

`MARS_SUMMARY_TIME` defaults to `08:00` in `America/Los_Angeles`. The job takes the 24 elapsed hours before that date's scheduled time and that Pacific calendar day. It uses the first occurrence of a repeated fall-back time and the first available minute after a spring-forward gap. On startup after the scheduled time it runs the current day if not recorded already; it does not automatically backfill missed dates. The model sees at most the 50 newest messages and 16,000 characters of source records; the digest notes omitted or shortened source material.

To backfill or test a date, use the same project, overlays and state volume:

```sh
docker compose --env-file /etc/mars/stack.env -f deploy/compose.yaml -f deploy/compose.model.yaml \
  --profile daily-summary run --rm daily-summary node --experimental-sqlite dist/start-summary.js --date 2025-03-04
```

This command really posts if that date is new and has a digest. Empty days create no post or file. A digest is saved as `daily-summary-YYYY-MM-DD.md` in the flat shared-files namespace before sending one Discord message. Shared files currently allow 200 active files; remove old digests from the active list as needed (their version history is retained).

The ledger records a date before writing or sending. If Discord times out or the process stops after delivery starts, it does not retry: Discord may already have accepted the message. Check the destination and the saved file before taking manual action. Never delete the ledger or start the job against a fresh volume to retry an uncertain delivery.
