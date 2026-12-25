# AURA AI

Autonomous marketing and customer-acquisition platform. The application lives in [`web/`](web/) — see [`web/README.md`](web/README.md), progress in [`PROGRESS.md`](PROGRESS.md).

## Install on any Linux server (one line)

Requirements: a Linux server (Ubuntu/Debian/Fedora/RHEL/Rocky/Alma/Amazon Linux/openSUSE, x86_64 or arm64) with **4 GB RAM or more**, root access, and ports 80 and 443 open. For a trusted HTTPS certificate, point a domain's DNS A record at the server first.

**Public repository**

```bash
curl -fsSL https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh | sudo bash -s -- --domain aura.example.com
```

**Private repository** — create a GitHub fine-grained token with read-only *Contents* access to this repository, then:

```bash
TOKEN=github_pat_xxx; curl -fsSL -H "Authorization: token $TOKEN" https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh | sudo bash -s -- --domain aura.example.com --token "$TOKEN"
```

The installer installs git and Docker (official get.docker.com script) if missing, downloads AURA to `/opt/aura`, opens ports 80/443, generates secrets, builds and starts the stack (PostgreSQL, web, worker, Caddy HTTPS, daily backups), waits until it is healthy and prints the one-time setup token. Open `https://<your-domain>/setup` to create the owner account. Without `--domain` AURA is served on the server's IP with a self-signed certificate.

**Update:** every push to `main` that passes CI becomes a GitHub release (`v1.0.N`). Owners and admins see a banner in the app when a newer release exists and install it from **Settings › Updates**: the server backs up its database, checks out the release, rebuilds, checks health and restores the previous version if the new one does not start. The installer sets this up (`web/scripts/install-updater.sh`); on an older install run `sudo bash /opt/aura/web/scripts/install-updater.sh` once. The release check needs no token (it falls back to the public releases feed when GitHub's API rate limit is reached); set `AURA_UPDATE_TOKEN` in `web/.env` for a private repository. You can also update by running the same install command again (keeps `.env`, secrets and data). Options: `--dir`, `--branch`, `--tag`, `--secrets`, `--no-docker` — see the top of [`install.sh`](install.sh). Operations, backups and rollback: [`web/docs/DEPLOY.md`](web/docs/DEPLOY.md).
