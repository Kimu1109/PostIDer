// ブラウザ内の秘密鍵保管（設計書 10章）。
import type { Bytes } from "./encoding.ts";
// 秘密鍵はエクスポート不可の CryptoKey のまま IndexedDB に保存する。サーバーへは送らない。

import type { Envelope, QuestionKeys } from "./protocol.ts";

const DB_NAME = "kotaepost";
const DB_VERSION = 1;

/** 設問者が保持する問題ごとの鍵 */
export interface StoredQuestion {
  qid: string;
  keys: QuestionKeys;
  fingerprint: string;
  createdAt: number;
  /** 設問者が自分用に控える問題文などのメモ。サーバーには送らない。 */
  memo?: string;
}

/** 回答者が保持する回答ごとの鍵 */
export interface StoredAnswer {
  rid: string;
  qid: string;
  keys: CryptoKeyPair;
  questionerEcdhPublicRaw: Bytes;
  questionerSignPublicRaw: Bytes;
  fingerprint: string;
  createdAt: number;
  /** 送信がまだ完了していない暗号化済み回答。送信できたら消す。 */
  pendingEnvelope?: Envelope;
  /** 回答者が自分用に控える回答内容のメモ。サーバーには送らない。 */
  memo?: string;
}

type StoreName = "questions" | "answers";

export class KeyStore {
  private readonly db: IDBDatabase;
  private constructor(db: IDBDatabase) {
    this.db = db;
  }

  static open(name = DB_NAME, factory: IDBFactory = globalThis.indexedDB): Promise<KeyStore> {
    return new Promise((resolve, reject) => {
      if (!factory) return reject(new Error("IndexedDB が利用できません"));
      const req = factory.open(name, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("questions")) db.createObjectStore("questions", { keyPath: "qid" });
        if (!db.objectStoreNames.contains("answers")) db.createObjectStore("answers", { keyPath: "rid" });
      };
      req.onsuccess = () => resolve(new KeyStore(req.result));
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("別のタブがデータベースを使用中です"));
    });
  }

  close() {
    this.db.close();
  }

  private run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      let result: T;
      req.onsuccess = () => (result = req.result);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? req.error);
      tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    });
  }

  /** 既存の同じIDは上書きしない（誤って鍵を失わないため）。 */
  putQuestion(q: StoredQuestion) {
    return this.run("questions", "readwrite", (s) => s.add(q)).then(() => undefined);
  }
  getQuestion(qid: string) {
    return this.run<StoredQuestion | undefined>("questions", "readonly", (s) => s.get(qid));
  }
  listQuestions() {
    return this.run<StoredQuestion[]>("questions", "readonly", (s) => s.getAll());
  }
  deleteQuestion(qid: string) {
    return this.run("questions", "readwrite", (s) => s.delete(qid)).then(() => undefined);
  }

  putAnswer(a: StoredAnswer) {
    return this.run("answers", "readwrite", (s) => s.add(a)).then(() => undefined);
  }
  /** 既存の回答レコードを更新する（送信完了の記録など） */
  updateAnswer(a: StoredAnswer) {
    return this.run("answers", "readwrite", (s) => s.put(a)).then(() => undefined);
  }
  getAnswer(rid: string) {
    return this.run<StoredAnswer | undefined>("answers", "readonly", (s) => s.get(rid));
  }
  listAnswers() {
    return this.run<StoredAnswer[]>("answers", "readonly", (s) => s.getAll());
  }
  deleteAnswer(rid: string) {
    return this.run("answers", "readwrite", (s) => s.delete(rid)).then(() => undefined);
  }
}

/** ブラウザにデータ削除を控えるよう依頼する（対応ブラウザのみ）。結果は保証されない。 */
export async function requestPersistentStorage(): Promise<boolean | null> {
  if (typeof navigator === "undefined" || !navigator.storage?.persist) return null;
  return navigator.storage.persist();
}
