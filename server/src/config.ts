// 設定は環境変数から読む。値の意味は README の「サーバー」を参照。

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  /** 回答期限が過ぎてから全データを消すまでの日数（設計書 9章・15章: 7日） */
  retentionDays: number;
  /** 回答期限として指定できる最大時間 */
  maxQuestionHours: number;
  /** 1問あたりの回答数の既定値と上限 */
  defaultMaxAnswers: number;
  maxAnswersLimit: number;
  /** 暗号文の最大バイト数（認証タグ込み） */
  maxCiphertextBytes: number;
  /** リクエスト本文の最大バイト数 */
  maxBodyBytes: number;
  /** 書き込み系の連投制限: 1つの接続元につき windowSeconds あたり writeLimit 回 */
  writeLimit: number;
  readLimit: number;
  rateWindowSeconds: number;
  /** リバースプロキシ（Caddy）の X-Forwarded-For を信用するか */
  trustProxy: boolean;
  /** 期限切れデータの削除を実行する間隔 */
  sweepIntervalSeconds: number;
}

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`環境変数 ${name} が不正です: ${v}`);
  return n;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: process.env.KOTAEPOST_HOST ?? "127.0.0.1",
    port: num("KOTAEPOST_PORT", 8787),
    dbPath: process.env.KOTAEPOST_DB ?? "./data/kotaepost.sqlite",
    retentionDays: num("KOTAEPOST_RETENTION_DAYS", 7),
    maxQuestionHours: num("KOTAEPOST_MAX_QUESTION_HOURS", 24 * 14),
    defaultMaxAnswers: num("KOTAEPOST_DEFAULT_MAX_ANSWERS", 30),
    maxAnswersLimit: num("KOTAEPOST_MAX_ANSWERS_LIMIT", 100),
    maxCiphertextBytes: num("KOTAEPOST_MAX_CIPHERTEXT_BYTES", 4096),
    maxBodyBytes: num("KOTAEPOST_MAX_BODY_BYTES", 16 * 1024),
    writeLimit: num("KOTAEPOST_WRITE_LIMIT", 20),
    readLimit: num("KOTAEPOST_READ_LIMIT", 300),
    rateWindowSeconds: num("KOTAEPOST_RATE_WINDOW_SECONDS", 600),
    trustProxy: process.env.KOTAEPOST_TRUST_PROXY === "1",
    sweepIntervalSeconds: num("KOTAEPOST_SWEEP_INTERVAL_SECONDS", 600),
    ...overrides,
  };
}
