# コタエポスト（PostIDer）

ホワイトボード企画のための匿名回答受付システム。回答と返答はブラウザ内で暗号化してから送信し、サーバーには暗号文だけを預ける。

設計の詳細はプロジェクトの設計書「匿名問題受付システム設計書 v0.1」を参照。

## 構成

| ディレクトリ | 内容 |
|---|---|
| `shared/` | 暗号プロトコル（Web Crypto API）、ID・フィンガープリント、IndexedDB の鍵保管 |
| `web/` | ブラウザ向けの画面（問題作成・回答・受信箱・返答の確認）と Chromebook 確認ページ `/check/` |
| `server/` | 暗号文を中継する API サーバー（Node.js 22.18 以上、SQLite は標準の `node:sqlite`） |

## 開発

```sh
npm install
npm test           # 暗号ライブラリの単体テスト
npm run typecheck
npm run dev:server # API を http://127.0.0.1:8787 で起動（data/dev.sqlite）
npm run dev:web    # http://localhost:5173/ と /check/（/api はサーバーへ転送）
npm run build:web  # dist/web に出力
```

## プロトコル v1 の要点

- ECDH P-256 → HKDF-SHA-256（メッセージごとに32バイトのランダム salt）→ AES-GCM 256bit（96bit IV）
- 返答は設問者の ECDSA P-256 鍵で署名し、回答者は署名を検証してから復号する
- AAD に「プロトコル名・種別・QID・RID・送信側鍵ID・受信側鍵ID」を長さ付きで連結して含める。別の問題・回答への暗号文の移し替えは復号エラーになる
- 秘密鍵はエクスポート不可の `CryptoKey` として IndexedDB に保存し、サーバーへは送らない
- フィンガープリント: ECDH 公開鍵と署名公開鍵から SHA-256 を計算し、先頭50bitを Crockford Base32 で10文字（5文字×2ブロック）。短期・小規模の運用を前提とした長さ
- QID は8文字（40bit、衝突時はサーバーで再生成）、RID も8文字（40bit。クライアントが生成し、衝突時はサーバーが 409 `rid_conflict` を返すので作り直す）

正規化ルールの詳細は `shared/src/protocol.ts` 冒頭のコメントにある。変更する場合は `PROTOCOL_VERSION` を上げる。

## Raspberry Pi への公開

[docs/deploy.md](docs/deploy.md) を参照。`deploy/install.sh` で Node.js・Caddy・systemd の設定までまとめて行う。

## Chromebook 確認ページ

`/check/` を学校の Chromebook で開き、「チェックを実行」ですべて ✓ になることを確認する。続けて「テスト用の鍵を保存」→ ブラウザや Chromebook を再起動 →「保存した鍵で復号」で、再起動後も鍵が残ることを確認する。HTTPS で配信する必要がある。

## サーバー

TypeScript を Node.js の型除去機能でそのまま実行する（ビルド不要）。外部の npm パッケージには依存しない。

| API | 内容 |
|---|---|
| `POST /api/questions` | `{ ecdhPub, signPub, expiresInHours, maxAnswers? }` → `{ qid, fingerprint, expiresAt, deleteAt, maxAnswers }` |
| `GET /api/questions/:qid` | 公開鍵・期限・回答数・受付中かどうか |
| `POST /api/questions/:qid/answers` | 暗号化済み回答（Envelope）。同じ内容の再送は 200、同じ RID の別内容は 409 |
| `GET /api/questions/:qid/answers` | 暗号化済み回答の一覧 |
| `PUT /api/answers/:rid/reply` | 署名付き暗号化返答。サーバーも設問者の署名を検証し、偽の返答は 403 |
| `GET /api/answers/:rid/reply` | 暗号化返答 |

- 保存するのは公開鍵・暗号文・期限だけ。問題文・回答本文・氏名・接続元 IP は保存しない
- 回答期限を過ぎると新しい回答は受け付けず、期限から `KOTAEPOST_RETENTION_DAYS`（既定7日）後に問題・回答・返答をまとめて削除する
- 接続元ごとの回数制限はメモリ上のハッシュで数えるだけで、記録しない
- リクエスト本文・URL・接続元はログに出さない。クエリ文字列付きの URL は拒否する

主な環境変数（既定値）: `KOTAEPOST_PORT`（8787）、`KOTAEPOST_DB`（./data/kotaepost.sqlite）、`KOTAEPOST_RETENTION_DAYS`（7）、`KOTAEPOST_MAX_QUESTION_HOURS`（336）、`KOTAEPOST_DEFAULT_MAX_ANSWERS`（30）、`KOTAEPOST_MAX_ANSWERS_LIMIT`（100）、`KOTAEPOST_WRITE_LIMIT`（10分あたり20回）、`KOTAEPOST_TRUST_PROXY`（Caddy の後ろで動かすときは 1）。一覧は `server/src/config.ts`。
