#!/usr/bin/env bash
# AURA one-line installer / updater for a Linux server (Ubuntu, Debian, Fedora, RHEL/Rocky/Alma, CentOS Stream,
# Amazon Linux, openSUSE). Run as root. Re-running it updates AURA to the latest commit and rebuilds.
#
# Public repository:
#   curl -fsSL https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh | sudo bash -s -- --domain aura.example.com
# Private repository (fine-grained token with read-only "Contents" access to this one repository):
#   curl -fsSL -H "Authorization: token <TOKEN>" https://raw.githubusercontent.com/visezion/AURA-AI/main/install.sh \
#     | sudo bash -s -- --domain aura.example.com --token <TOKEN>
#
# Options (or the matching environment variables):
#   --domain NAME     public domain whose DNS A/AAAA record points to this server (AURA_DOMAIN). Without it AURA
#                     is served on this server's IP with a self-signed certificate (browser warning).
#   --token TOKEN     GitHub token for a private repository (GITHUB_TOKEN). Used only for downloading; never stored.
#   --dir PATH        install directory (AURA_DIR, default /opt/aura)
#   --branch NAME     git branch (AURA_BRANCH, default main)
#   --http-port N / --https-port N   host ports for AURA's HTTPS proxy (default 80/443); use e.g. 8080/8443 when
#                     another web server already uses 80/443 on this machine
#   --tag TAG         image tag for this build (AURA_IMAGE_TAG), e.g. 2026-12-24; keeps older images for rollback
#   --secrets         keep POSTGRES_PASSWORD / AURA_SECRET_KEY in ./secrets files (Docker secrets) instead of .env
#   --http-only       plain HTTP on the HTTP port, no certificate (private network or behind an HTTPS proxy only);
#                     kept for later updates. --https switches back.
#   --no-docker       do not install Docker automatically (fail if it is missing)
set -euo pipefail

REPO="${AURA_REPO:-visezion/AURA-AI}"
DIR="${AURA_DIR:-/opt/aura}"
BRANCH="${AURA_BRANCH:-main}"
DOMAIN="${AURA_DOMAIN:-}"
TOKEN="${GITHUB_TOKEN:-}"
TAG="${AURA_IMAGE_TAG:-}"
SECRETS=0
HTTP_MODE=""
INSTALL_DOCKER=1
HTTP_PORT="${AURA_HTTP_PORT:-}"
HTTPS_PORT="${AURA_HTTPS_PORT:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --dir) DIR="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    --http-port) HTTP_PORT="${2:-}"; shift 2 ;;
    --https-port) HTTPS_PORT="${2:-}"; shift 2 ;;
    --secrets) SECRETS=1; shift ;;
    --http-only) HTTP_MODE=--http-only; shift ;;
    --https) HTTP_MODE=--https; shift ;;
    --no-docker) INSTALL_DOCKER=0; shift ;;
    -h|--help) sed -n 2,24p "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
die() { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root: put 'sudo' before 'bash' in the command."
[ "$(uname -s)" = "Linux" ] || die "this installer supports Linux only."
case "$(uname -m)" in x86_64|amd64|aarch64|arm64) ;; *) die "unsupported CPU architecture $(uname -m) (need x86_64 or arm64)." ;; esac

# ---------------------------------------------------------------- packages
say "Installing base packages (git, curl, openssl)"
pm=""
for c in apt-get dnf yum zypper; do command -v "$c" >/dev/null 2>&1 && { pm="$c"; break; }; done
need=()
for b in git curl openssl; do command -v "$b" >/dev/null 2>&1 || need+=("$b"); done
if [ ${#need[@]} -gt 0 ]; then
  case "$pm" in
    apt-get) DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need[@]}" ca-certificates ;;
    dnf|yum) "$pm" install -y -q "${need[@]}" ca-certificates ;;
    zypper) zypper --non-interactive install "${need[@]}" ca-certificates ;;
    *) die "no supported package manager found; install ${need[*]} manually and re-run." ;;
  esac
fi

# ---------------------------------------------------------------- docker
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  [ "$INSTALL_DOCKER" = 1 ] || die "Docker Engine with the Compose plugin is missing (see https://docs.docker.com/engine/install/)."
  say "Installing Docker Engine + Compose plugin (official script from get.docker.com)"
  case "$pm" in
    zypper) zypper --non-interactive install docker docker-compose ;;
    *)
      if grep -qi "amazon linux" /etc/os-release 2>/dev/null; then
        "$pm" install -y -q docker
        mkdir -p /usr/local/lib/docker/cli-plugins
        curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" -o /usr/local/lib/docker/cli-plugins/docker-compose
        chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
      else
        tmp="$(mktemp)"; curl -fsSL https://get.docker.com -o "$tmp"; sh "$tmp"; rm -f "$tmp"
      fi ;;
  esac
fi
if command -v systemctl >/dev/null 2>&1; then systemctl enable --now docker >/dev/null 2>&1 || true; fi
docker info >/dev/null 2>&1 || die "Docker is installed but the daemon is not running (try: systemctl start docker)."
docker compose version >/dev/null 2>&1 || die "the Docker Compose plugin is missing."

# ---------------------------------------------------------------- code
say "Downloading AURA ($REPO, branch $BRANCH) into $DIR"
git_auth=()
if [ -n "$TOKEN" ]; then
  # Header passed per command: the token is never written to .git/config, the remote URL or disk.
  git_auth=(-c "http.https://github.com/.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$TOKEN" | base64 | tr -d '\n')")
fi
url="https://github.com/$REPO.git"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" remote set-url origin "$url"
  git "${git_auth[@]}" -C "$DIR" fetch --depth 1 origin "$BRANCH" || die "git fetch failed (private repository? pass --token)."
  git -C "$DIR" checkout -q -B "$BRANCH" FETCH_HEAD
  git -C "$DIR" reset -q --hard FETCH_HEAD   # .env, secrets/ and Docker volumes are untracked and kept
else
  mkdir -p "$(dirname "$DIR")"
  git "${git_auth[@]}" clone -q --depth 1 --branch "$BRANCH" "$url" "$DIR" \
    || die "git clone failed. If the repository is private, pass --token <fine-grained token with read access>."
fi
echo "commit: $(git -C "$DIR" log -1 --format='%h %s')"

# ---------------------------------------------------------------- firewall
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  say "Opening ports ${HTTP_PORT:-80}/${HTTPS_PORT:-443} in ufw"; ufw allow "${HTTP_PORT:-80}/tcp" >/dev/null; ufw allow "${HTTPS_PORT:-443}/tcp" >/dev/null; ufw allow "${HTTPS_PORT:-443}/udp" >/dev/null
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
  say "Opening ports ${HTTP_PORT:-80}/${HTTPS_PORT:-443} in firewalld"
  firewall-cmd -q --permanent --add-port="${HTTP_PORT:-80}/tcp" --add-port="${HTTPS_PORT:-443}/tcp" --add-port="${HTTPS_PORT:-443}/udp" && firewall-cmd -q --reload
fi

# ---------------------------------------------------------------- domain
if [ -z "$DOMAIN" ]; then
  current="$(grep -E '^AURA_DOMAIN=' "$DIR/web/.env" 2>/dev/null | cut -d= -f2- || true)"
  if [ -n "$current" ] && [ "$current" != "localhost" ]; then DOMAIN="$current"; else
    DOMAIN="$(hostname -I 2>/dev/null | awk '{print $1}')"
    echo "NOTE: no --domain given; using this server's address $DOMAIN with a self-signed certificate."
    echo "      For a trusted certificate and public pages, point a domain at this server and re-run with --domain."
  fi
fi

# ---------------------------------------------------------------- port check
for p in "${HTTP_PORT:-80}" "${HTTPS_PORT:-443}"; do
  if command -v ss >/dev/null 2>&1 && ss -ltnH "sport = :$p" 2>/dev/null | grep -q . && ! docker ps --format '{{.Names}} {{.Ports}}' | grep -E '^aura-' | grep -q ":$p->"; then
    die "port $p is already used by another program or container (e.g. nginx). Re-run with --http-port 8180 --https-port 8543 (any free ports)."
  fi
done

# ---------------------------------------------------------------- deploy
say "Configuring, building and starting AURA (the first build takes 5-15 minutes)"
args=(--domain "$DOMAIN")
[ -z "$TAG" ] || args+=(--tag "$TAG")
[ -z "$HTTP_PORT" ] || args+=(--http-port "$HTTP_PORT")
[ -z "$HTTPS_PORT" ] || args+=(--https-port "$HTTPS_PORT")
[ "$SECRETS" = 0 ] || args+=(--secrets)
[ -z "$HTTP_MODE" ] || args+=("$HTTP_MODE")
cd "$DIR/web"
# The Update button in Settings > Updates: a systemd unit installs new GitHub releases on request.
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  bash scripts/install-updater.sh || echo "NOTE: the in-app updater could not be set up; re-run this installer to update."
fi
bash scripts/deploy.sh "${args[@]}"

say "AURA is installed in $DIR"
cat <<EOF
Update later:     Settings > Updates in the app (owners and admins), or re-run the same one-line command
Status:           cd $DIR/web && docker compose ps
Logs:             cd $DIR/web && docker compose logs -f web worker
Stop / start:     cd $DIR/web && docker compose stop   |   docker compose up -d
Backups:          daily into the 'backups' Docker volume (see $DIR/web/docs/DEPLOY.md)
EOF
