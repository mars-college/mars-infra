# Mars character gateway

One shared Discord bot receives role mentions and replies. Hosted characters run
through `claude -p` or a private OpenAI-compatible model server. External
characters queue mentions for their owner's agent. Characters speak through
channel webhooks with their own name and avatar. All committed IDs, context,
credentials and fixtures are synthetic.

## Local proof

```sh
npm ci
npm run build
npm test
npm run smoke
npm run smoke:real
# Also exercise actual Claude tool use against the local fake Mars MCP:
MARS_TEST_REAL_CLAUDE=1 npm test
```

`smoke` uses synthetic Discord ingress, a synthetic CLI subprocess, real local
MCP HTTP and a local webhook sink. `smoke:real` substitutes the operator's real
Claude login and prints persona replies and latency; Discord remains synthetic.
The opt-in test proves the actual model subprocess can call a scoped MCP tool.
Tests cover registry ownership, the loopback contract, slash-command handlers,
channel isolation and idempotent provisioning against fake REST.
None of these fixtures claims a real Discord message was delivered.

## Private configuration

Copy `config/example.yaml` outside the checkout and replace synthetic IDs. Keep
real YAML, context, webhook URLs, tokens, SQLite state and environment files in
private operator storage. Start with:

```sh
node --env-file=/private/gateway.env dist/start.js /private/characters.yaml
# Or set MARS_CHARACTERS_CONFIG in the managed service environment.
```

Each hosted character can set:

- `owner_discord_id`: registry owner; edits/deletion/speaking require that user.
- `channel_ids`: optional allowlist of parent channels. If omitted, a hosted
  character can be invoked anywhere the bot receives events in the configured
  guild, unless the gateway has a static `channels` list.
- `context_files`: files strictly confined to `context_root` (symlink escape is
  denied); reread each turn.
- `resources`: exact Mars resource URI allowlist.
- `mcp_tools`: any subset of `list_resources`, `read_resource`, `cuelight__list_nodes`,
  `cuelight__play`, `files_list`, `files_read`, `files_write`, `files_append_row`,
  `files_delete`, `files_history`, and `files_restore`. Empty/omitted means no
  model tools.
  Screen tools need a trusted Discord author and `MARS_CHARACTER_REQUESTER_KEY`
  pointing to a private Ed25519 PEM outside character workspaces. Register its
  public key and the character service name in Mars MCP's `characterBridge`,
  separate from Chiba's key. Allow a `timeout_ms` of 300000 for video imports.
- `allowed_member_roles`: optional current-member role gate, checked on every
  incoming message. Character roles are selectors, not access entitlements.
- `files_member_role`: optional current-member Discord role required for the
  files tools, independently of whether the character answers other questions.

`mcp.url` configures the Mars MCP URL; `MARS_MCP_URL` overrides it when set
and is validated identically. `mcp.token_env: MARS_MCP_TOKEN` identifies the service principal
bearer. The gateway preloads only listed resource context. For model tool access,
a per-run loopback MCP proxy forwards only the tools named for that character
and filters catalog resources to its allowed URIs. For file mutations the
gateway supplies the Discord author's ID and attaches the returned web link to
the channel reply. File access via the web link still requires Discord sign-in.
Upstream service credentials remain in the proxy, never in CLI arguments or
environment.

The CLI uses `--tools ''`, an exact `mcp__mars__...` allowlist and
`--strict-mcp-config` with only that scoped Mars server. No Bash/file tools or
other MCP servers are available. Tool runs use restricted mode, no setting
sources, hooks or slash commands; native safe mode disables MCP, so it is used
only for the no-tool lane. Both lanes disable session persistence. The global
queue, subprocess wall-clock timeout, output cap and shutdown cancellation remain
bounded. State directories are private. This is not an OS sandbox.

## Run a character on a local model

Start the [local-model Compose profile](../deploy/README.md) on a host with an
NVIDIA GPU. Add these keys to the character's existing entry in `characters`,
or in `gateway.characters` when using the provisioning script:

```yaml
runner: openai
openai:
  base_url: http://local-model:8080/v1
  model: mars-local
```

For an endpoint outside Compose, use its private base URL up to and including
`/v1`, not `/chat/completions`, and its configured model name. The gateway sends
the character prompt, permitted context, and tool results to that endpoint; use
only a trusted server. The local runner does not require a Claude credential.
Omit `runner` or set `runner: claude` to use Claude for other characters.

Both runners use the same per-run Mars MCP proxy and member, resource, and tool
allowlists. The local runner makes at most eight model calls and eight tool calls
(one model call when no tools are available), caps model HTTP output at 256 KiB
total, and uses `timeout_ms` for the entire model and tool run. Only final text
and confirmed file links go to Discord.

To exercise the real runner with synthetic Mars resources, point this specific
test at a **locally reachable** model endpoint:

```sh
MARS_TEST_OPENAI_BASE_URL=http://127.0.0.1:8080/v1 \
  node --import tsx --test tests/openai-model.test.ts
```

It checks the two existing persona prompts and eight tool requests, including
file writes to the in-memory MCP fixture. It reports end-to-end latency for
each prompt. Set `MARS_TEST_OPENAI_MODEL` if the endpoint uses an alias other than
`mars-local`. The Compose profile does not publish a port.

### Model evaluation

One run per candidate on an RTX 4090 (24 GB), using the same llama.cpp
`b12843` CUDA image, 32,768-token context and one slot. Latencies include
the gateway runner, model requests and any MCP calls; model startup is
excluded. VRAM is the server process after model load.

| Candidate | Persona prompts | Strict tool cases | Total | Median latency | VRAM |
| --- | ---: | ---: | ---: | ---: | ---: |
| GPT-OSS-20B MXFP4 | 2/2 | 8/8 | 10/10 | 574 ms | 12,296 MiB |
| Qwen3-30B-A3B-Instruct-2507 Q4_K_M | 1/2 | 7/8 | 8/10 | 369 ms | 21,156 MiB |

GPT-OSS-20B was selected for higher accuracy and more GPU headroom.
Qwen gave the correct Chiba facts without the requested citations and called
an unneeded list tool before a direct file read. The strict grader checks
answers and the calls actually observed by MCP, not just reported success.

| Case | GPT-OSS-20B | Qwen3-30B-A3B |
| --- | ---: | ---: |
| Chiba persona | 707 ms | 372 ms (fail) |
| andy9 persona | 307 ms | 147 ms |
| List files | 619 ms | 359 ms |
| Read file | 457 ms | 401 ms (fail) |
| Write file | 519 ms | 487 ms |
| List Cuelight nodes | 479 ms | 250 ms |
| List then read | 1,281 ms | 366 ms |
| Copy file | 971 ms | 714 ms |
| Read permitted resource | 529 ms | 321 ms |
| Combine two sources | 862 ms | 427 ms |

Compared model revisions: [GPT-OSS-20B MXFP4][gpt-revision] and
[Qwen3-30B-A3B-Instruct-2507 Q4_K_M][qwen-revision].

[gpt-revision]: https://huggingface.co/ggml-org/gpt-oss-20b-GGUF/tree/41e8a94d15d62070b36cf4553a0250717ecf46b8
[qwen-revision]: https://huggingface.co/unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF/tree/eea7b2be5805a5f151f8847ede8e5f9a9284bf77

## Discord safety and provisioning

Enable the app's Message Content intent. Lazy hosted delivery requires View
Channel, Manage Webhooks, and Manage Roles. Static fixture provisioning can
also use Manage Channels. The bot's role must sit above the character roles.
Administrator is not required. Invocation checks do not change a channel's
audience: never have a character post private file contents to Discord.

Mention the character's **role**, not plain text `@Chiba`, or reply to a tracked
character message. Plain ambient messages do not invoke a model. Bot/webhook
input is ignored. Output disables user/role/everyone pings. Delivery/reply maps,
owner inboxes and the inference queue are bounded. Threads use their parent
webhook while reply attribution remains channel/thread scoped.

Provision fixtures from a private YAML:

```yaml
guild_id: "100"
owner_discord_id: "400"
bot_token_env: DISCORD_BOT_TOKEN
fallback_channel_ids: ["200", "201"]
config_path: characters.yaml
credentials_path: gateway.env
gateway:
  context_root: context
  state_root: state
  api_port: 4401
  gateway_token_env: MARS_GATEWAY_TOKEN
  mcp:
    url: http://127.0.0.1:4400/mcp
    token_env: MARS_MCP_TOKEN
  characters:
    - id: chiba
      resources: ["mars://demo/guide", "mars://demo/kitchen"]
      mcp_tools: [list_resources, read_resource, cuelight__list_nodes, cuelight__play]
    - id: andy9
      resources: ["mars://demo/kitchen"]
      mcp_tools: [list_resources, read_resource]
```

```sh
node --env-file=/private/bot.env --import tsx scripts/provision.ts /private/provision.yaml
```

Provisioning first checks guild membership; absence returns `not-installed`
(exit 2) without writes. Otherwise it reconciles permissionless mentionable
`mars-2027`, `Chiba`, `andy9` roles, `mars-general` and `mars-kitchen`, a bot-owned
webhook per allowed channel, and guild `/character` commands. If channel creation
is forbidden, the first fallback channel is general and the second kitchen (one
fallback may serve both). Chiba is scoped to general, andy9 to kitchen. Repeated
runs reuse existing objects. Files are private (`0600`, directories `0700`). It
does not assign the community role to members: grant that role to intended users
before invoking the hosted characters. After provisioning, restart the managed
service. While the bot is absent the service serves health/registry on loopback
and reports `waiting_for_guild_install`; it does not attempt Discord delivery.

For hosted delivery without a channel allowlist, set `lazy_webhooks: true`,
omit `fallback_channel_ids`, and list the hosted characters under
`gateway.characters`. Provisioning creates no channels or webhooks. It creates
the permissionless `cohort_role` (default `mars-2027`) if missing, leaves an
existing cohort role alone, and provisions the character roles and commands.
The gateway lazily creates or reuses a bot-owned webhook on the first reply in
each channel. Set a hosted character's `channel_ids` to restrict it. Owner
API sends and external-character relays still require static channels.

For an existing guild, instead set `channel_ids` to the IDs of approved text
channels on **each** `gateway.characters` entry and omit `fallback_channel_ids`.
Provisioning then checks those channels before making changes, provisions only
the listed characters, uses only those channels, and creates no new channels.
Existing cohort-role permissions and mention settings are left unchanged.


## Puppetmaster registry and API

SQLite `characters.sqlite` lives in `state_root`, with owner identities, external
mention inboxes and reply attribution. Hosted config entries are seeded as
operator-owned; owner edits survive restart, and deleted hosted entries do not
silently resurrect. External creation makes a mentionable permissionless role.
Only its owner may edit/delete/speak or read its inbox. Guild slash commands
`/character create|edit|delete|list` use the same registry and invoking Discord
user as actor. Slash responses are private and suppress pings.

External characters require an HTTPS avatar URL at creation. For a registry
without hosted characters, set `characters: []`.

Set `api_port` and a generated `MARS_GATEWAY_TOKEN` (at least 32 characters) to
serve **127.0.0.1 only**. Mars MCP is the trusted bearer holder and supplies the
Discord subject as `actorDiscordId`; never expose this API without the bearer.

| Request | JSON / result |
| --- | --- |
| `GET /healthz` | service/Discord readiness (no bearer required) |
| `GET /v1/characters` | `{characters:[{id,name,description,ownerDiscordId,roleId,roleMention,mode,avatarUrl,channelIds}]}` |
| `POST /v1/characters` | `{actorDiscordId,name,description,avatarUrl}` → 201 external character |
| `PATCH /v1/characters/:id` | `{actorDiscordId,name?,description?,avatarUrl?}` |
| `DELETE /v1/characters/:id` | `{actorDiscordId}` → `{deleted:true}`; removes role |
| `POST /v1/characters/:id/messages` | `{actorDiscordId,channelId,content,replyToMessageId?}` → `{messageId,channelId,characterId}` |
| `GET /v1/characters/:id/mentions?actorDiscordId=…&after=…` | `{mentions:[{messageId,channelId,authorId,authorName,content,createdAt}]}` |

All `/v1` requests require `Authorization: Bearer …`. Contract errors are
`{error:"not_owner"|"not_found"|"channel_not_allowed"|"invalid"}` with
403/404/400. Discord delivery failure returns 500, without raw SDK diagnostics.
On a configured channel, `allowed_member_roles` restricts owner API sends to
actors with at least one listed role. The gateway reads the actor's current
guild membership from Discord before each send; other channels are unchanged.
Webhook API messages use the character's name/avatar and disable mentions;
`replyToMessageId` adds a Discord message link because webhook execution cannot
create a native Discord reply. External role mentions and replies are queued,
not sent through the hosted model. Inbox storage retains the latest 1,000 per
character; `after` compares Discord snowflake IDs and does not consume messages.

## Boundaries

No Eden, Mongo, Ably, Modal, cloud controller or additional per-character bot is
required. Public PRs do not grant credentials, deployment rights, arbitrary
execution or access to private manifests. Gene's live Eden deployment is not
inspected or changed. The pattern follows Eve's shared-bot V3 architecture;
this local gateway keeps its own ownership and capability checks.
