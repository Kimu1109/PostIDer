// 接続元ごとの簡単な回数制限。接続元はメモリ上でハッシュ化して数えるだけで、保存もログ出力もしない。

import { createHash, randomBytes } from "node:crypto";

export class RateLimiter {
  private readonly counts = new Map<string, { n: number; resetAt: number }>();
  // 起動ごとに変わる鍵でハッシュ化し、メモリ上にも生のIPを残さない
  private readonly pepper = randomBytes(16);
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** 許可なら true。 */
  hit(clientKey: string, now = Date.now()): boolean {
    const k = createHash("sha256").update(this.pepper).update(clientKey).digest("base64url");
    if (this.counts.size > 10_000) this.prune(now);
    const e = this.counts.get(k);
    if (!e || e.resetAt <= now) {
      this.counts.set(k, { n: 1, resetAt: now + this.windowMs });
      return true;
    }
    e.n++;
    return e.n <= this.limit;
  }

  prune(now = Date.now()) {
    for (const [k, e] of this.counts) if (e.resetAt <= now) this.counts.delete(k);
  }
}
