# コタエポスト（PostIDer）

ホワイトボード企画のための匿名回答受付システム。回答と返答はブラウザ内で暗号化してから送信し、サーバーには暗号文だけを預ける。

設計の詳細はプロジェクトの設計書「匿名問題受付システム設計書 v0.1」を参照。

## 構成

| ディレクトリ | 内容 |
|---|---|
| `shared/` | 暗号プロトコル（Web Crypto API）、ID・フィンガープリント、IndexedDB の鍵保管 |
| `web/` | ブラウザ向けページ（現在は Chromebook 確認ページのみ） |

## 開発

```sh
npm install
npm test           # 暗号ライブラリの単体テスト
npm run typecheck
npm run dev:web    # http://localhost:5173/check/
npm run build:web  # dist/web に出力
```

## プロトコル v1 の要点

- ECDH P-256 → HKDF-SHA-256（メッセージごとに32バイトのランダム salt）→ AES-GCM 256bit（96bit IV）
- 返答は設問者の ECDSA P-256 鍵で署名し、回答者は署名を検証してから復号する
- AAD に「プロトコル名・種別・QID・RID・送信側鍵ID・受信側鍵ID」を長さ付きで連結して含める。別の問題・回答への暗号文の移し替えは復号エラーになる
- 秘密鍵はエクスポート不可の `CryptoKey` として IndexedDB に保存し、サーバーへは送らない
- フィンガープリント: ECDH 公開鍵と署名公開鍵から SHA-256 を計算し、先頭100bitを Crockford Base32 で20文字（5文字×4ブロック）
- QID は8文字（40bit、衝突時はサーバーで再生成）、RID は16文字（80bit）

正規化ルールの詳細は `shared/src/protocol.ts` 冒頭のコメントにある。変更する場合は `PROTOCOL_VERSION` を上げる。

## Chromebook 確認ページ

`/check/` を学校の Chromebook で開き、「チェックを実行」ですべて ✓ になることを確認する。続けて「テスト用の鍵を保存」→ ブラウザや Chromebook を再起動 →「保存した鍵で復号」で、再起動後も鍵が残ることを確認する。HTTPS で配信する必要がある。
