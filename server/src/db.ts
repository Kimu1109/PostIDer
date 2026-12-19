// SQLite（Node 標準の node:sqlite）。保存するのは公開鍵・暗号文・期限だけ。
// 回答本文・問題文・氏名・接続元IPは保存しない。

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface QuestionRow {
  qid: string;
  ecdh_pub: string;
  sign_pub: string;
  expires_at: number;
  delete_at: number;
  max_answers: number;
}

export interface AnswerRow {
  rid: string;
  qid: string;
  envelope: string;
  epk: string;
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS questions (
        qid         TEXT PRIMARY KEY,
        ecdh_pub    TEXT NOT NULL,
        sign_pub    TEXT NOT NULL,
        expires_at  INTEGER NOT NULL,
        delete_at   INTEGER NOT NULL,
        max_answers INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS answers (
        rid      TEXT PRIMARY KEY,
        qid      TEXT NOT NULL REFERENCES questions(qid) ON DELETE CASCADE,
        seq      INTEGER NOT NULL,
        envelope TEXT NOT NULL,
        epk      TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS answers_qid ON answers(qid, seq);
      CREATE TABLE IF NOT EXISTS replies (
        rid      TEXT PRIMARY KEY REFERENCES answers(rid) ON DELETE CASCADE,
        envelope TEXT NOT NULL
      ) STRICT;
    `);
  }

  close() {
    this.db.close();
  }

  /** QID が衝突したら false を返す */
  insertQuestion(q: QuestionRow): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO questions (qid, ecdh_pub, sign_pub, expires_at, delete_at, max_answers)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(q.qid, q.ecdh_pub, q.sign_pub, q.expires_at, q.delete_at, q.max_answers);
    return r.changes === 1;
  }

  getQuestion(qid: string): QuestionRow | undefined {
    return this.db.prepare(`SELECT * FROM questions WHERE qid = ?`).get(qid) as QuestionRow | undefined;
  }

  countAnswers(qid: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM answers WHERE qid = ?`).get(qid) as { n: number }).n;
  }

  getAnswer(rid: string): AnswerRow | undefined {
    return this.db.prepare(`SELECT rid, qid, envelope, epk FROM answers WHERE rid = ?`).get(rid) as
      | AnswerRow
      | undefined;
  }

  /**
   * 件数上限の確認と挿入を1つのトランザクションで行う。
   * 戻り値: "ok" | "full" | "duplicate"
   */
  insertAnswer(a: AnswerRow, maxAnswers: number): "ok" | "full" | "duplicate" {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.getAnswer(a.rid)) {
        this.db.exec("ROLLBACK");
        return "duplicate";
      }
      const n = this.countAnswers(a.qid);
      if (n >= maxAnswers) {
        this.db.exec("ROLLBACK");
        return "full";
      }
      this.db
        .prepare(`INSERT INTO answers (rid, qid, seq, envelope, epk) VALUES (?, ?, ?, ?, ?)`)
        .run(a.rid, a.qid, n + 1, a.envelope, a.epk);
      this.db.exec("COMMIT");
      return "ok";
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  listAnswers(qid: string): string[] {
    return (
      this.db.prepare(`SELECT envelope FROM answers WHERE qid = ? ORDER BY seq`).all(qid) as { envelope: string }[]
    ).map((r) => r.envelope);
  }

  upsertReply(rid: string, envelope: string) {
    this.db
      .prepare(`INSERT INTO replies (rid, envelope) VALUES (?, ?) ON CONFLICT(rid) DO UPDATE SET envelope = excluded.envelope`)
      .run(rid, envelope);
  }

  getReply(rid: string): string | undefined {
    return (this.db.prepare(`SELECT envelope FROM replies WHERE rid = ?`).get(rid) as { envelope: string } | undefined)
      ?.envelope;
  }

  /** delete_at を過ぎた問題を、回答・返答ごと削除する */
  sweep(now: number): number {
    const r = this.db.prepare(`DELETE FROM questions WHERE delete_at <= ?`).run(now);
    if (Number(r.changes) > 0) this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return Number(r.changes);
  }
}
