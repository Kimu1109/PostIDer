// サーバー API の呼び出し。送るのは公開鍵と暗号文だけ。

import type { Envelope } from "@kotaepost/shared";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 通信そのものが失敗した（送信できたか不明） */
export class NetworkError extends Error {}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
  } catch {
    throw new NetworkError("サーバーに接続できませんでした。通信状態を確認してやり直してください");
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* 本文なし */
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? "unknown", data?.message ?? `エラー (${res.status})`);
  return data as T;
}

export interface QuestionInfo {
  qid: string;
  ecdhPub: string;
  signPub: string;
  expiresAt: number;
  deleteAt: number;
  maxAnswers: number;
  answerCount: number;
  open: boolean;
}

export interface CreatedQuestion {
  qid: string;
  fingerprint: string;
  expiresAt: number;
  deleteAt: number;
  maxAnswers: number;
}

export const api = {
  createQuestion: (b: { ecdhPub: string; signPub: string; expiresInHours: number; maxAnswers: number }) =>
    call<CreatedQuestion>("POST", "/api/questions", b),
  getQuestion: (qid: string) => call<QuestionInfo>("GET", `/api/questions/${qid}`),
  postAnswer: (qid: string, env: Envelope) =>
    call<{ rid: string; duplicate?: boolean }>("POST", `/api/questions/${qid}/answers`, env),
  listAnswers: (qid: string) => call<{ answers: Envelope[] }>("GET", `/api/questions/${qid}/answers`),
  putReply: (rid: string, env: Envelope) => call<{ rid: string }>("PUT", `/api/answers/${rid}/reply`, env),
  getReply: async (rid: string): Promise<Envelope | null> => {
    try {
      return (await call<{ reply: Envelope }>("GET", `/api/answers/${rid}/reply`)).reply;
    } catch (e) {
      if (e instanceof ApiError && e.code === "reply_not_found") return null;
      throw e;
    }
  },
};
