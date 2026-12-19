# Raspberry Pi への公開手順

対象: Raspberry Pi 5 + SSD、Ubuntu Server（arm64）、ddo.jp のサブドメイン。

## 事前準備

1. **ドメインが自宅を指していること**: ddo.jp の管理画面で、サブドメインの IP アドレスを自宅のグローバル IP に更新する（IP が変わる回線なら、ddo.jp の自動更新も設定する）。
2. **ポート転送**: ルーターで TCP 80 と 443 を Pi の LAN 内 IP に転送する。Caddy が Let's Encrypt から証明書を取るのに 80 番が必要。
3. **Pi の時刻**: `timedatectl` で NTP 同期が有効か確認する（証明書の検証に必要）。
4. **学校のルール**: 学校の Chromebook から個人サーバーへ接続してよいか、利用規則を確認する（設計書 11章・14章）。

## インストール

```sh
sudo git clone https://github.com/Kimu1109/PostIDer /opt/kotaepost
cd /opt/kotaepost
sudo ./deploy/install.sh あなたのサブドメイン.ddo.jp
```

`install.sh` が行うこと:

- Node.js 22（NodeSource）と Caddy（公式 apt リポジトリ）を入れる
- 専用ユーザー `kotaepost` を作る
- `npm ci` → 単体テスト → 画面のビルド（Pi 上でもテストが通ることを確認する）
- `kotaepost.service` を systemd に登録して起動（DB は `/var/lib/kotaepost/`、権限を絞った設定）
- Caddy の設定を書き込み、HTTPS で公開する（アクセスログは出さない）

リポジトリが非公開の場合、Pi で `git clone` するには GitHub の認証（デプロイキーなど）が必要。

## 更新

```sh
sudo /opt/kotaepost/deploy/update.sh
```

## 状態確認

```sh
systemctl status kotaepost caddy
journalctl -u kotaepost -n 50   # サーバーのログ（本文や接続元は出ない）
journalctl -u caddy -n 50       # 証明書取得の失敗などはここに出る
```

## 公開後の確認（設計書 13章 5・14章）

架空の問題とテスト用データで行う。本物の報酬や個人情報は使わない。

1. 学校の Chromebook で `https://<ドメイン>/check/` を開き、全項目が ✓ になる。
2. 同じページで「テスト用の鍵を保存」→ Chromebook を再起動 →「保存した鍵で復号」が成功する。
3. 設問者役の端末で問題を作り、QID とフィンガープリントを紙に書く。
4. 回答者役の Chromebook で、紙の値を入力して回答する。わざと1文字違うフィンガープリントを入れると先に進めないことも確かめる。
5. Chromebook の開発者ツール（Network）で、送信内容が暗号文だけであることを確かめる。
6. 設問者役が受信箱で回答を読み、返答を送る。回答者役が「返答を見る」で読める。
7. Pi で DB に平文がないことを確かめる:
   `sudo -u kotaepost node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('/var/lib/kotaepost/kotaepost.sqlite');for(const t of ['questions','answers','replies'])console.log(t,d.prepare('select * from '+t).all())"`
8. `journalctl -u kotaepost -u caddy` に回答本文・返答・接続元 IP が出ていない。
9. ブラウザのデータを消すと読めなくなることを、参加者向けの案内に書いておく。
