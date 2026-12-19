#!/usr/bin/env bash
# 最新の main を取り込んで再起動する: sudo /opt/kotaepost/deploy/update.sh
set -euo pipefail
if [[ $EUID -ne 0 ]]; then echo "sudo で実行してください" >&2; exit 1; fi
cd /opt/kotaepost
git pull --ff-only
npm ci --no-audit --no-fund
npm test
npm run build:web
install -m 0644 deploy/kotaepost.service /etc/systemd/system/kotaepost.service
systemctl daemon-reload
systemctl restart kotaepost
sleep 1
curl -fsS http://127.0.0.1:8787/api/health && echo
echo "更新しました。Caddyfile を変えた場合は install.sh を再実行してください。"
