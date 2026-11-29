# Mars service catalog

**Yes** means a recipe exists, not that a deployment is live. Cloudflare is an edge target; its tunnel can forward to origin services without running them. [services.yaml](services.yaml) records the ports, GPU, volumes, secret names and notes for every target.

| Service | Homelab | VPS | Cloudflare |
|---|---|---|---|
| MCP + Discord OAuth | [Yes](../deploy/homelab.md) | [Yes](../deploy/README.md) | No |
| Agents gateway | [Yes](../deploy/homelab.md) | [Yes](../deploy/README.md) | No |
| Cuelight control | [Yes](../deploy/homelab.md) | [Yes](../deploy/README.md) | No |
| Cuelight PostgreSQL | [Yes](../deploy/homelab.md) | [Yes](../deploy/README.md) | No |
| Discord-gated shared files | [Yes](../deploy/homelab.md) | [Yes](../deploy/README.md) | No |
| GPU model server | [Yes](../deploy/homelab.md) | No | No |
| Drive + Sheets source | [Yes](../deploy/sources.md) | [Yes](../deploy/sources.md) | No |
| Google Calendar source | [Yes](../deploy/sources.md) | [Yes](../deploy/sources.md) | No |
| Discord archive + search | [Yes](../deploy/sources.md) | [Yes](../deploy/sources.md) | No |
| Daily summary | [Yes](../deploy/sources.md) | [Yes](../deploy/sources.md) | No |
| Public static site | No | No | [Yes](../deploy/cloudflare.md) |
| Public HTTPS ingress | [Yes](../deploy/homelab.md) | [Yes](../deploy/README.md) | [Yes](../deploy/cloudflare.md) |

From the repo root, with Python 3.11+ and PyYAML (`apt install python3-yaml` on Ubuntu):

```sh
python3 catalog/validate.py
python3 catalog/validate.py --markdown
python3 -m unittest discover -s tests -v
```

Keep the README table in sync with `--markdown` when changing support.
