// API（設計書 9章）。サーバーは暗号文の保管・配信だけを行い、平文を受け取らない。
//
//   POST /api/questions                  問題登録（公開鍵・期限・回答数上限）→ QID
//   GET  /api/questions/:qid             問題の公開情報
//   POST /api/questions/:qid/answers     暗号化済み回答の投稿
//   GET  /api/questions/:qid/answers     暗号化済み回答の一覧
//   PUT  /api/answers/:rid/reply         署名付き暗号化返答の投稿（サーバーでも署名を検証）
//   GET  /api/answers/:rid/reply         暗号化返答の取得
//
// ログ方針: リクエスト本文・URL・接続元を記録しない。想定外のエラーのみ、種類だけを出力する。

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ProtocolError,
  QID_LENGTH,
  RID_LENGTH,
  fingerprintRaw,
  fromBase64Url,
  importEcdhPublicKey,
  importVerifyKey,
  newQid,
  normalizeId,
  validateEnvelopeShape,
  verifyReplySignature,
} from "@kotaepost/shared";
import type { Config } from "./config.ts";
import { RateLimiter } from "./ratelimit.ts";
import type { Store } from "./db.ts";

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export interface AppDeps {
  config: Config;
  store: Store;
  now?: () => number;
}

export function createApp({ config, store, now = Date.now }: AppDeps) {
  const writeLimiter = new RateLimiter(config.writeLimit, config.rateWindowSeconds * 1000);
  const readLimiter = new RateLimiter(config.readLimit, config.rateWindowSeconds * 1000);

  function clientKey(req: IncomingMessage): string {
    if (config.trustProxy) {
      const xff = req.headers["x-forwarded-for"];
      const last = (Array.isArray(xff) ? xff.join(",") : xff ?? "").split(",").pop()?.trim();
      if (last) return last;
    }
    return req.socket.remoteAddress ?? "unknown";
  }

  async function readJson(req: IncomingMessage): Promise<unknown> {
    const type = req.headers["content-type"] ?? "";
    if (!/^application\/json(\s*;|$)/i.test(type))
      throw new HttpError(415, "unsupported_media_type", "Content-Type は application/json にしてください");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > config.maxBodyBytes) throw new HttpError(413, "too_large", "送信データが大きすぎます");
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new HttpError(400, "bad_json", "JSON の形式が不正です");
    }
  }

  function parseQid(s: string): string {
    const qid = normalizeId(s, QID_LENGTH);
    if (!qid) throw new HttpError(400, "bad_qid", "QID の形式が不正です");
    return qid;
  }
  function parseRid(s: string): string {
    const rid = normalizeId(s, RID_LENGTH);
    if (!rid) throw new HttpError(400, "bad_rid", "RID の形式が不正です");
    return rid;
  }

  function liveQuestion(qid: string) {
    const q = store.getQuestion(qid);
    if (!q || q.delete_at <= now()) throw new HttpError(404, "question_not_found", "問題が見つかりません");
    return q;
  }

  // ------------------------------------------------------------ handlers

  async function createQuestion(body: unknown) {
    const b = (body ?? {}) as Record<string, unknown>;
    if (typeof b.ecdhPub !== "string" || typeof b.signPub !== "string")
      throw new HttpError(400, "bad_request", "公開鍵がありません");
    let ecdhRaw, signRaw;
    try {
      ecdhRaw = fromBase64Url(b.ecdhPub);
      signRaw = fromBase64Url(b.signPub);
      await importEcdhPublicKey(ecdhRaw);
      await importVerifyKey(signRaw);
    } catch {
      throw new HttpError(400, "bad_key", "公開鍵の形式が不正です");
    }
    const hours = b.expiresInHours;
    if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0 || hours > config.maxQuestionHours)
      throw new HttpError(400, "bad_expiry", `回答期限は ${config.maxQuestionHours} 時間以内で指定してください`);
    const maxAnswers = b.maxAnswers ?? config.defaultMaxAnswers;
    if (typeof maxAnswers !== "number" || !Number.isInteger(maxAnswers) || maxAnswers < 1 || maxAnswers > config.maxAnswersLimit)
      throw new HttpError(400, "bad_max_answers", `回答数の上限は 1〜${config.maxAnswersLimit} で指定してください`);

    const expiresAt = now() + Math.round(hours * HOUR);
    const row = {
      ecdh_pub: b.ecdhPub,
      sign_pub: b.signPub,
      expires_at: expiresAt,
      delete_at: expiresAt + config.retentionDays * DAY,
      max_answers: maxAnswers,
    };
    for (let attempt = 0; attempt < 10; attempt++) {
      const qid = newQid();
      if (store.insertQuestion({ qid, ...row })) {
        return {
          status: 201,
          body: {
            qid,
            fingerprint: await fingerprintRaw(ecdhRaw, signRaw),
            expiresAt,
            deleteAt: row.delete_at,
            maxAnswers,
          },
        };
      }
    }
    throw new Error("QID の生成に失敗しました");
  }

  function getQuestion(qid: string) {
    const q = liveQuestion(qid);
    const answerCount = store.countAnswers(qid);
    return {
      status: 200,
      body: {
        qid: q.qid,
        ecdhPub: q.ecdh_pub,
        signPub: q.sign_pub,
        expiresAt: q.expires_at,
        deleteAt: q.delete_at,
        maxAnswers: q.max_answers,
        answerCount,
        open: q.expires_at > now() && answerCount < q.max_answers,
      },
    };
  }

  function postAnswer(qid: string, body: unknown) {
    const q = liveQuestion(qid);
    if (q.expires_at <= now()) throw new HttpError(410, "question_closed", "回答期限を過ぎています");
    const env = validateEnvelopeShape(body, "answer", { maxCiphertextBytes: config.maxCiphertextBytes });
    if (env.qid !== qid) throw new HttpError(400, "qid_mismatch", "QID が一致しません");
    const envelope = JSON.stringify(env);
    const result = store.insertAnswer({ rid: env.rid, qid, envelope, epk: env.epk! }, q.max_answers);
    if (result === "duplicate") {
      // 同じ内容の再送（通信失敗後のリトライ）なら成功扱いにする
      const existing = store.getAnswer(env.rid);
      if (existing?.envelope === envelope) return { status: 200, body: { rid: env.rid, duplicate: true } };
      throw new HttpError(409, "rid_conflict", "この RID は既に使われています");
    }
    if (result === "full") throw new HttpError(409, "question_full", "この問題の回答数が上限に達しました");
    return { status: 201, body: { rid: env.rid } };
  }

  function listAnswers(qid: string) {
    liveQuestion(qid);
    return { status: 200, body: { answers: store.listAnswers(qid).map((s) => JSON.parse(s)) } };
  }

  async function putReply(rid: string, body: unknown) {
    const answer = store.getAnswer(rid);
    if (!answer) throw new HttpError(404, "answer_not_found", "回答が見つかりません");
    const q = liveQuestion(answer.qid);
    const env = validateEnvelopeShape(body, "reply", { maxCiphertextBytes: config.maxCiphertextBytes });
    if (env.rid !== rid || env.qid !== answer.qid) throw new HttpError(400, "id_mismatch", "QID または RID が一致しません");
    const ok = await verifyReplySignature(env, {
      qid: answer.qid,
      rid,
      questionerEcdhPublicRaw: fromBase64Url(q.ecdh_pub),
      questionerSignPublicRaw: fromBase64Url(q.sign_pub),
      respondentPublicRaw: fromBase64Url(answer.epk),
    });
    if (!ok) throw new HttpError(403, "signature_invalid", "設問者の署名を確認できません");
    store.upsertReply(rid, JSON.stringify(env));
    return { status: 200, body: { rid } };
  }

  function getReply(rid: string) {
    const answer = store.getAnswer(rid);
    if (!answer) throw new HttpError(404, "answer_not_found", "回答が見つかりません");
    liveQuestion(answer.qid);
    const reply = store.getReply(rid);
    if (!reply) throw new HttpError(404, "reply_not_found", "まだ返答はありません");
    return { status: 200, body: { reply: JSON.parse(reply) } };
  }

  // ------------------------------------------------------------ routing

  type Result = { status: number; body: unknown };

  async function route(req: IncomingMessage): Promise<Result> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.search) throw new HttpError(400, "query_not_allowed", "クエリ文字列は使えません");
    const parts = url.pathname.split("/").filter(Boolean);
    const m = req.method ?? "GET";
    const isWrite = m !== "GET" && m !== "HEAD";
    if (!(isWrite ? writeLimiter : readLimiter).hit(clientKey(req)))
      throw new HttpError(429, "rate_limited", "短時間に操作が多すぎます。しばらく待ってからやり直してください");

    if (parts[0] !== "api") throw new HttpError(404, "not_found", "見つかりません");
    const [, a, id, sub] = parts;
    if (parts.length > 4) throw new HttpError(404, "not_found", "見つかりません");

    if (a === "health" && !id && m === "GET") return { status: 200, body: { ok: true } };

    if (a === "questions") {
      if (!id && !sub && m === "POST") return createQuestion(await readJson(req));
      if (id && !sub && m === "GET") return getQuestion(parseQid(id));
      if (id && sub === "answers" && m === "POST") return postAnswer(parseQid(id), await readJson(req));
      if (id && sub === "answers" && m === "GET") return listAnswers(parseQid(id));
    }
    if (a === "answers" && id && sub === "reply") {
      if (m === "PUT") return putReply(parseRid(id), await readJson(req));
      if (m === "GET") return getReply(parseRid(id));
    }
    throw new HttpError(404, "not_found", "見つかりません");
  }

  function send(res: ServerResponse, status: number, body: unknown) {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(data),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(data);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const r = await route(req);
      send(res, r.status, r.body);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
      if (e instanceof ProtocolError) return send(res, 400, { error: e.code, message: e.message });
      // 入力値を含めない
      console.error("unexpected error:", e instanceof Error ? e.name : typeof e);
      send(res, 500, { error: "internal", message: "サーバー内部でエラーが発生しました" });
    }
  };
}
