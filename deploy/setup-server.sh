#!/usr/bin/env bash
# One-shot setup for a fresh Ubuntu/Debian VPS.
# Run as root:  bash setup-server.sh
#
# Installs Node.js, creates the monsys service account, installs MonSys as a
# systemd service, and installs cloudflared ready to be connected to your
# Cloudflare account.

set -euo pipefail

APP_DIR=/opt/monsys
SERVICE_USER=monsys

echo "==> Installing Node.js 22 and tools"
apt-get update -qq
apt-get install -y -qq curl ca-certificates gnupg iputils-ping >/dev/null
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "    node $(node -v)"

echo "==> Creating service user '$SERVICE_USER'"
id -u "$SERVICE_USER" >/dev/null 2>&1 || useradd --system --home "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"

echo "==> Preparing $APP_DIR"
mkdir -p "$APP_DIR"/{data,logs}
cd "$APP_DIR"

if [ ! -f package.json ]; then
  echo "!! Upload the MonSys files into $APP_DIR first (see DEPLOY.md), then re-run."
  exit 1
fi

echo "==> Installing dependencies"
npm install --omit=dev --no-audit --no-fund

if [ ! -f .env ]; then
  echo "!! No .env found in $APP_DIR. Copy .env.example to .env and fill it in."
  exit 1
fi
chmod 600 .env
chown -R "$SERVICE_USER":"$SERVICE_USER" "$APP_DIR"

echo "==> Installing the systemd service"
cp deploy/monsys.service /etc/systemd/system/monsys.service
systemctl daemon-reload
systemctl enable --now monsys
sleep 3
systemctl --no-pager --lines=15 status monsys || true

echo "==> Installing cloudflared (for the public https:// address)"
if ! command -v cloudflared >/dev/null 2>&1; then
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -qq
  apt-get install -y -qq cloudflared >/dev/null
fi
echo "    cloudflared $(cloudflared --version 2>/dev/null | head -1)"

cat <<'NEXT'

============================================================
MonSys is installed and running locally on 127.0.0.1:5055

Next, publish it at https://monsys.auniquedeveloper.com :

  cloudflared tunnel login
  cloudflared tunnel create monsys
  cloudflared tunnel route dns monsys monsys.auniquedeveloper.com

Then create /etc/cloudflared/config.yml with:

  tunnel: monsys
  credentials-file: /root/.cloudflared/<TUNNEL-ID>.json
  ingress:
    - hostname: monsys.auniquedeveloper.com
      service: http://127.0.0.1:5055
    - service: http_status:404

And start it:

  cloudflared service install
  systemctl enable --now cloudflared

Useful commands:
  systemctl status monsys          # is it running
  journalctl -u monsys -f          # live logs
  tail -f /opt/monsys/logs/server.log
============================================================
NEXT
