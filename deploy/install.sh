#!/usr/bin/env bash
# コタエポストを Raspberry Pi（Ubuntu Server）に入れる。何度実行しても同じ結果になる。
#
#   sudo git clone https://github.com/Kimu1109/PostIDer /opt/kotaepost
#   cd /opt/kotaepost
#   sudo ./deploy/install.sh あなたのサブドメイン.ddo.jp
#
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR=/opt/kotaepost
NODE_MAJOR=22
NODE_MIN="22.18.0"

if [[ $EUID -ne 0 ]]; then echo "sudo で実行してください" >&2; exit 1; fi
if [[ -z "$DOMAIN" ]]; then echo "使い方: sudo $0 <ドメイン>" >&2; exit 1; fi
if [[ ! "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]]; then echo "ドメインの形式が不正です: $DOMAIN" >&2; exit 1; fi
if [[ "$(cd "$(dirname "$0")/.." && pwd)" != "$APP_DIR" ]]; then
  echo "リポジトリを $APP_DIR に置いてから実行してください" >&2; exit 1
fi

step() { printf '\n==> %s\n' "$*"; }

version_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]; }

step "必要なパッケージ"
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg git debian-keyring debian-archive-keyring apt-transport-https

step "Node.js ${NODE_MAJOR}"
if ! command -v node >/dev/null || ! version_ge "$(node -v | tr -d v)" "$NODE_MIN"; then
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -y -q nodejs
fi
node -v

step "Caddy"
if ! command -v caddy >/dev/null; then
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi
caddy version

step "実行用ユーザー"
id kotaepost >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin kotaepost

step "依存関係のインストール・テスト・ビルド"
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm test
npm run build:web

step "サーバーの自動起動（systemd）"
install -m 0644 deploy/kotaepost.service /etc/systemd/system/kotaepost.service
systemctl daemon-reload
systemctl enable kotaepost
systemctl restart kotaepost

step "Caddy の設定（$DOMAIN）"
sed "s/{\$KOTAEPOST_DOMAIN}/$DOMAIN/" deploy/Caddyfile > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl enable caddy
systemctl reload caddy || systemctl restart caddy

if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  step "ファイアウォール"
  ufw allow 80/tcp
  ufw allow 443/tcp
fi

step "動作確認"
sleep 1
curl -fsS http://127.0.0.1:8787/api/health && echo
cat <<MSG

完了しました。
  - https://$DOMAIN/        アプリ
  - https://$DOMAIN/check/  Chromebook 確認ページ

証明書の取得には、ルーターでポート 80 と 443 をこの Pi に転送し、
$DOMAIN が自宅のグローバル IP を指している必要があります。
状態の確認: systemctl status kotaepost caddy / journalctl -u caddy -n 50
MSG
