# Cloudflare Free: Pages, DNS and tunnel ingress

Cloudflare is an edge target, not a replacement for the Mars Compose host. As of 2026-11-29, the supported pieces are:

| Piece | Recipe |
|---|---|
| Public static website | Build the static site (`npm ci` and `npm run build` for an Astro site; output `dist/`). Create a **Pages** project with the git build or [direct-upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) flow, deploy only the static output, and verify on the assigned Pages hostname. Attach your custom domain from the Pages project's **Custom domains** tab after verifying the preview. Free Pages allows 500 builds/month, 20,000 files and up to 25 MiB per asset ([limits](https://developers.cloudflare.com/pages/platform/limits/)). No private files, Discord tokens, or app state in the build. |
| Authoritative DNS | [Add the zone](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/) to Cloudflare, import and review DNS records (including mail), and update registrar nameservers. DNS hosting can be free; registering a domain isn't included. |
| HTTPS for a homelab | Follow [Cloudflare Tunnel](homelab.md#cloudflare-tunnel). It needs a domain on Cloudflare, a connector token on the host and outbound port 7844, not an inbound firewall rule. Keep Discord OAuth, PostgreSQL, Cuelight, the private files, the agents gateway and the GPU model running on the origin. Only the MCP and Cuelight web endpoints are routed. |

Cloudflare's HTTP proxy applies request-size and timeout limits: Free has a [100 MB request-body limit](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/#cloudflare-specific-information), even with Tunnel. Keep resumable Cuelight upload chunks below that cap. Prove streaming MCP and playback on the chosen route before cutover.

## Possible future port: MCP on Workers + R2/D1

No Workers port is included. Rough estimate: **2–4 engineering weeks** for a tested MCP, Discord OAuth and files port. Replace the Node HTTP server and test the SDK's streaming transport on `fetch`; map SQLite auth/session and file metadata to D1, move versioned file bodies to private R2, migrate data, and repeat OAuth/RBAC proofs. Cuelight's yt-dlp/FFmpeg subprocess work and the Discord gateway and GPU runtime would stay on a host. Measure [Workers CPU/runtime limits](https://developers.cloudflare.com/workers/platform/limits/) (Free: 10 ms CPU per request and 100,000 requests/day), [D1 quotas](https://developers.cloudflare.com/d1/platform/limits/) and [R2 pricing and free allowances](https://developers.cloudflare.com/r2/pricing/) before calling a port production-ready or free. The budget excludes porting the other services.
