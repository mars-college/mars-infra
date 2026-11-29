# Homelab: Ubuntu, NVIDIA GPU and a public HTTPS tunnel

Run the [same Compose stack](README.md#set-configuration-and-start) on an Ubuntu 24.04 amd64 GPU host. Choose `cloudflare` or `funnel` as the first argument to `compose-homelab`. Neither mode needs router port forwarding. Cloudflare publishes no Docker ports; Funnel publishes only the two IPv4 loopback origins below. PostgreSQL, the gateway API and the model server have no public routes. As in the VPS recipe, use browser Cuelight nodes; neither tunnel forwards a native node's client certificate.

## Prepare the host

1. Establish key-only administrative SSH over a private network. Keep the original session and console access while enabling the firewall. For example, for SSH over Tailscale, run as root from a reviewed checkout:

   ```sh
   deploy/bootstrap homelab tailscale0
   apt-get install -y git rsync ubuntu-drivers-common
   ```

   Use the actual private SSH interface. Confirm a second SSH login works before closing the first. Bootstrap installs Docker and Compose, enables unattended security updates, and permits SSH on that interface only; review and remove any pre-existing public rules or NAT forwards yourself. Use Docker Engine 28+ for loopback publication and Compose 2.30+ for the overlay and raw env-file features. Unlike the VPS bootstrap, homelab leaves existing swap untouched. Keep existing swap for host memory spikes, or use `swapoff` and remove the corresponding reviewed `/etc/fstab` entry if the dedicated host has sufficient RAM and latency matters; swap does not increase VRAM.
2. If needed, use `ubuntu-drivers list --gpgpu` and `ubuntu-drivers install --gpgpu` to install a supported driver. Reboot after driver installation and run `nvidia-smi`.
3. Install the **stable apt** [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html#with-apt-ubuntu-debian) from NVIDIA's signed repository. Configure Docker and check that a disposable container can see the GPU:

   ```sh
   sudo nvidia-ctk runtime configure --runtime=docker
   sudo systemctl restart docker
   sudo docker run --rm --gpus all ubuntu:24.04 nvidia-smi
   ```

## Configure and start

Use the [shared setup](README.md#set-configuration-and-start) for `stack.env`, the Cuelight token, the Discord application, and the private catalog. Use one of the following `compose()` definitions for **every** Compose command in that setup. Each selects its ingress and enables `compose.model.yaml`'s `local-model` profile; omit `--profile local-model` if you intentionally want the Claude-only stack on this host.

### Cloudflare Tunnel

- Put the public zone on Cloudflare. In a [remotely managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/), add two published application routes: `mcp.example.org` → `http://caddy:8080`; `cuelight.example.org` → `http://caddy:8081`. Set the corresponding `MCP_HOST` and `CUELIGHT_HOST` in `stack.env`. Enable edge HTTPS. Bypass edge caching for both service hostnames, including authenticated downloads. Do not add a Cloudflare Access login in front of these endpoints unless every MCP client and Cuelight browser node can use it; Discord OAuth and the application credentials enforce access at the origin.
- Put `TUNNEL_TOKEN` in `$MARS_CONFIG_DIR/cloudflared.env` at mode `0600`, in raw env-file format. The connector needs outbound TCP/UDP 7844; it listens only on the Compose network for local traffic. Do not pass the token on the command line or check it into source.

```sh
compose() { ./compose-homelab cloudflare /etc/mars/stack.env --profile local-model "$@"; }
```

### Tailscale Funnel

- Install Tailscale on the **host**. Confirm MagicDNS and HTTPS are enabled, and that the owning tailnet's Funnel policy permits this device. No custom zone is required. Use the machine's actual `*.ts.net` DNS name as `MCP_HOST`; use that same name with `:8443` as `CUELIGHT_HOST`. The TCP 443 and 8443 listeners are at the tunnel; don't open those ports on the router or host firewall.

```sh
compose() { ./compose-homelab funnel /etc/mars/stack.env --profile local-model "$@"; }
sudo tailscale funnel --bg --https=443 http://127.0.0.1:8080
sudo tailscale funnel --bg --https=8443 http://127.0.0.1:8081
sudo tailscale funnel status
```

- Funnel is public, has bandwidth limits, and may be a poor fit for busy Cuelight video. See [Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel#requirements-and-limitations). To retire it, use `sudo tailscale funnel --https=443 off` and `sudo tailscale funnel --https=8443 off`. To retire the Cloudflare connector, use `compose stop cloudflared` and remove its public routes before revoking its token. When switching modes, retire the old tunnel and then run the new Compose selection with `up -d --remove-orphans --wait`.

## Model runner and cutover checks

The GPU model API is on the project network at `http://local-model:8080/v1`. When provisioning a hosted character, add these keys to its entry in `gateway.characters` (or to the character entry in `characters.yaml` when not provisioning):

```yaml
runner: openai
openai:
  base_url: http://local-model:8080/v1
  model: mars-local
```

The first start downloads and verifies about 12.1 GB of weights into the `model_cache` volume. Consult [the gateway runner guide](../agents/README.md) for GPU sizing and tool requirements. From `deploy/`, run `compose --parallel 1 up -d --build --wait --wait-timeout 1800`, then `compose ps -a`. Verify `../bin/check-http https://$MCP_HOST` and `curl -fsS https://$CUELIGHT_HOST/health` from outside your tailnet, substituting the actual authorities. Register the exact `https://$MCP_HOST/auth/discord/callback` before testing Discord OAuth, and verify a role-gated file read and a Cuelight browser assignment. With the old Discord gateway stopped, verify a live character reply uses the local runner and returns MCP context. Stop the new gateway before restarting the old one if rolling back; do not run two Discord gateways on the same bot.

For state transfer, follow the [volume and PostgreSQL procedure](README.md#move-to-another-vm), using the homelab `compose()` at the destination. When changing public origins, register the new callback and expect fresh MCP authorization and browser node re-pairing; Cuelight browser credentials are origin-specific.
