# Optional MCP sources

These sources run in the same MCP container on the VPS and homelab; there are no extra public listeners. Put source secrets and options in `$MARS_CONFIG_DIR/sources.env` (mode `0600`, raw env format), and source entries in the private resource catalog. Keep the role allowlists explicit. Restart with the target's `compose up -d --wait mars-mcp mars-agents` after config changes. `mars-agents` is included because it shares MCP's network namespace.

| Source | Configuration |
|---|---|
| Drive and Sheets | Set `MARS_GOOGLE_SERVICE_ACCOUNT_JSON` to compact service-account JSON and grant that account Viewer access to the selected files. Add `google: {fileId, kind}` to each catalog entry. |
| Google Calendar | Set a private env key such as `MARS_CALENDAR_ICS_URL` to the ICS subscription URL (no Google Cloud project). Add `kind: calendar` and `icsUrlEnv: MARS_CALENDAR_ICS_URL` to the catalog entry. |
| Discord archive and search | Set `DISCORD_BOT_TOKEN` and `MARS_DISCORD_ARCHIVE_PATH=/state/discord.sqlite`. Use the deployed MCP `DISCORD_GUILD_ID` and make sure the bot can read only the intended channels. Optional `MARS_DISCORD_PUBLIC_CHANNELS` and `MARS_DISCORD_EXCLUDED_CHANNELS` are JSON arrays of Discord channel ID strings. `MARS_DISCORD_POLL_SECONDS` defaults to 60. Back up the index with the MCP volume. Search results are filtered to channels the authenticated member can see; don't enable the index on an unrelated guild. |

Use an MCP revision that includes the sources you enable. Verify allowed and denied reads with real Discord members before using the sources in production.

The daily summary is planned, not deployed. It will need the Discord archive, calendar, a model runner, a schedule and one destination channel. Do not schedule a command until a job exists.
