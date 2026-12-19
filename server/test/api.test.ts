import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  decryptAnswer,
  decryptReply,
  encryptAnswer,
  encryptReply,
  exportPublicKey,
  fingerprintRaw,
  fromBase64Url,
  generateAnswerKeys,
  generateQuestionKeys,
  newRid,
  toBase64Url,
  type Envelope,
} from "@kotaepost/shared";
import { createApp } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db.ts";

let server: Server;
let store: Store;
let base: string;
let clock: number;
const logs: string[] = [];

async function start(overrides: Partial<Config> = {}) {
  store = new Store(":memory:");
  clock = Date.UTC(2027, 0, 10, 3, 0, 0);
  const config = loadConfig({ writeLimit: 1000, readLimit: 1000, ...overrides });
  server = createServer(createApp({ config, store, now: () => clock }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  logs.length = 0;
  for (const m of ["log", "error", "warn", "info"] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  await start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((r) => server.close(r));
  store.close();
});

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}

async function newQuestion(opts: { expiresInHours?: number; maxAnswers?: number } = {}) {
  const keys = await generateQuestionKeys();
  const ecdhRaw = await exportPublicKey(keys.ecdh.publicKey);
  const signRaw = await exportPublicKey(keys.sign.publicKey);
  const r = await api("POST", "/api/questions", {
    ecdhPub: toBase64Url(ecdhRaw),
    signPub: toBase64Url(signRaw),
    expiresInHours: opts.expiresInHours ?? 48,
    ...(opts.maxAnswers ? { maxAnswers: opts.maxAnswers } : {}),
  });
  expect(r.status).toBe(201);
  return { keys, ecdhRaw, signRaw, qid: r.body.qid as string, res: r.body };
}

async function makeAnswer(qid: string, ecdhRaw: Uint8Array, text = "答えは 42") {
  const answerKeys = await generateAnswerKeys();
  const rid = newRid();
  const env = await encryptAnswer({
    qid,
    rid,
    answer: text,
    questionerEcdhPublicRaw: ecdhRaw as never,
    answerKeys,
  });
  return { env, rid, answerKeys };
}

describe("一連の流れ", () => {
  it("問題登録 → 回答 → 復号 → 署名付き返答 → 回答者が復号", async () => {
    const q = await newQuestion();
    expect(q.qid).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(q.res.fingerprint).toBe(await fingerprintRaw(q.ecdhRaw, q.signRaw));

    // 回答者: 公開鍵を取得してフィンガープリントを照合
    const info = await api("GET", `/api/questions/${q.qid}`);
    expect(info.body.open).toBe(true);
    const fp = await fingerprintRaw(fromBase64Url(info.body.ecdhPub), fromBase64Url(info.body.signPub));
    expect(fp).toBe(q.res.fingerprint);

    const a = await makeAnswer(q.qid, fromBase64Url(info.body.ecdhPub), "答えは 42");
    expect((await api("POST", `/api/questions/${q.qid}/answers`, a.env)).status).toBe(201);

    // 設問者: 一覧を取得して復号
    const list = await api("GET", `/api/questions/${q.qid}/answers`);
    expect(list.body.answers).toHaveLength(1);
    const dec = await decryptAnswer(list.body.answers[0], q.qid, q.keys);
    expect(dec.answer).toBe("答えは 42");

    const reply = await encryptReply({
      qid: q.qid,
      rid: a.rid,
      message: "正解。月曜昼休みに図書室前",
      respondentPublicRaw: dec.respondentPublicRaw,
      questionKeys: q.keys,
    });
    expect((await api("PUT", `/api/answers/${a.rid}/reply`, reply)).status).toBe(200);

    // 回答者: 返答を取得して検証・復号
    const got = await api("GET", `/api/answers/${a.rid}/reply`);
    const msg = await decryptReply(got.body.reply, {
      expectedQid: q.qid,
      expectedRid: a.rid,
      answerKeys: a.answerKeys,
      questionerEcdhPublicRaw: fromBase64Url(info.body.ecdhPub),
      questionerSignPublicRaw: fromBase64Url(info.body.signPub),
      fingerprint: fp,
    });
    expect(msg.message).toBe("正解。月曜昼休みに図書室前");

    // DB の全行とログに平文が含まれない
    const dump = JSON.stringify(
      ["questions", "answers", "replies"].map((t) => store.db.prepare(`SELECT * FROM ${t}`).all()),
    );
    for (const secret of ["答えは", "42", "図書室", "正解"]) {
      expect(dump).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
    }
    expect(dump).not.toContain("127.0.0.1");
  });

  it("小文字やハイフン付きの QID でも取得できる", async () => {
    const q = await newQuestion();
    const messy = `${q.qid.slice(0, 4).toLowerCase()}-${q.qid.slice(4)}`;
    expect((await api("GET", `/api/questions/${messy}`)).body.qid).toBe(q.qid);
  });

  it("応答はキャッシュされない", async () => {
    const q = await newQuestion();
    const r = await api("GET", `/api/questions/${q.qid}`);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("問題登録の入力チェック", () => {
  it("壊れた公開鍵・期限・上限を拒否する", async () => {
    const keys = await generateQuestionKeys();
    const good = {
      ecdhPub: toBase64Url(await exportPublicKey(keys.ecdh.publicKey)),
      signPub: toBase64Url(await exportPublicKey(keys.sign.publicKey)),
      expiresInHours: 24,
    };
    expect((await api("POST", "/api/questions", { ...good, ecdhPub: "AAAA" })).body.error).toBe("bad_key");
    expect((await api("POST", "/api/questions", { ...good, expiresInHours: 0 })).body.error).toBe("bad_expiry");
    expect((await api("POST", "/api/questions", { ...good, expiresInHours: 24 * 15 })).body.error).toBe("bad_expiry");
    expect((await api("POST", "/api/questions", { ...good, maxAnswers: 1000 })).body.error).toBe("bad_max_answers");
    expect((await api("POST", "/api/questions", { ...good, maxAnswers: 1.5 })).body.error).toBe("bad_max_answers");
  });

  it("JSON 以外やクエリ文字列を拒否する", async () => {
    const r = await fetch(`${base}/api/questions`, { method: "POST", body: "x", headers: { "content-type": "text/plain" } });
    expect(r.status).toBe(415);
    expect((await api("GET", "/api/questions/ABCDEFGH?answer=secret")).status).toBe(400);
  });

  it("大きすぎる本文を拒否する", async () => {
    const r = await api("POST", "/api/questions", { pad: "x".repeat(20_000) });
    expect(r.status).toBe(413);
  });
});

describe("回答の投稿", () => {
  it("形式が不正な暗号文を拒否する", async () => {
    const q = await newQuestion();
    const { env } = await makeAnswer(q.qid, q.ecdhRaw);
    const post = (e: unknown) => api("POST", `/api/questions/${q.qid}/answers`, e);
    expect((await post({ ...env, extra: "平文" })).status).toBe(400);
    expect((await post({ ...env, iv: "AAAA" })).status).toBe(400);
    expect((await post({ ...env, epk: "AAAA" })).status).toBe(400);
    expect((await post({ ...env, type: "reply" })).status).toBe(400);
    expect((await post({ ...env, ct: toBase64Url(new Uint8Array(5000)) })).status).toBe(400);
    const other = await newQuestion();
    expect((await api("POST", `/api/questions/${other.qid}/answers`, env)).body.error).toBe("qid_mismatch");
  });

  it("同じ内容の再送は成功扱い、同じ RID の別内容は拒否する", async () => {
    const q = await newQuestion();
    const { env } = await makeAnswer(q.qid, q.ecdhRaw);
    const post = (e: Envelope) => api("POST", `/api/questions/${q.qid}/answers`, e);
    expect((await post(env)).status).toBe(201);
    const again = await post(env);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    const ct = fromBase64Url(env.ct);
    ct[0]! ^= 1;
    expect((await post({ ...env, ct: toBase64Url(ct) })).body.error).toBe("rid_conflict");
    expect((await api("GET", `/api/questions/${q.qid}/answers`)).body.answers).toHaveLength(1);
  });

  it("回答数の上限を超えると拒否する", async () => {
    const q = await newQuestion({ maxAnswers: 2 });
    for (let i = 0; i < 2; i++)
      expect((await api("POST", `/api/questions/${q.qid}/answers`, (await makeAnswer(q.qid, q.ecdhRaw)).env)).status).toBe(201);
    const r = await api("POST", `/api/questions/${q.qid}/answers`, (await makeAnswer(q.qid, q.ecdhRaw)).env);
    expect(r.body.error).toBe("question_full");
    expect((await api("GET", `/api/questions/${q.qid}`)).body.open).toBe(false);
  });

  it("回答期限後は投稿できないが、一覧は削除まで取得できる", async () => {
    const q = await newQuestion({ expiresInHours: 1 });
    const { env } = await makeAnswer(q.qid, q.ecdhRaw);
    expect((await api("POST", `/api/questions/${q.qid}/answers`, env)).status).toBe(201);
    clock += 61 * 60_000;
    const late = await makeAnswer(q.qid, q.ecdhRaw);
    expect((await api("POST", `/api/questions/${q.qid}/answers`, late.env)).status).toBe(410);
    expect((await api("GET", `/api/questions/${q.qid}/answers`)).body.answers).toHaveLength(1);
  });
});

describe("返答の投稿", () => {
  async function answered() {
    const q = await newQuestion();
    const a = await makeAnswer(q.qid, q.ecdhRaw);
    await api("POST", `/api/questions/${q.qid}/answers`, a.env);
    const respondentPublicRaw = await exportPublicKey(a.answerKeys.publicKey);
    return { q, a, respondentPublicRaw };
  }

  it("設問者以外が署名した返答はサーバーが拒否する", async () => {
    const { q, a, respondentPublicRaw } = await answered();
    const attacker = await generateQuestionKeys();
    const forged = await encryptReply({
      qid: q.qid,
      rid: a.rid,
      message: "偽の案内",
      respondentPublicRaw,
      questionKeys: { ecdh: q.keys.ecdh, sign: attacker.sign },
    });
    const r = await api("PUT", `/api/answers/${a.rid}/reply`, forged);
    expect(r.status).toBe(403);
    expect((await api("GET", `/api/answers/${a.rid}/reply`)).status).toBe(404);
  });

  it("別の回答宛ての返答を流用できない", async () => {
    const one = await answered();
    const b = await makeAnswer(one.q.qid, one.q.ecdhRaw);
    await api("POST", `/api/questions/${one.q.qid}/answers`, b.env);
    const reply = await encryptReply({
      qid: one.q.qid,
      rid: one.a.rid,
      message: "x",
      respondentPublicRaw: one.respondentPublicRaw,
      questionKeys: one.q.keys,
    });
    expect((await api("PUT", `/api/answers/${b.rid}/reply`, reply)).body.error).toBe("id_mismatch");
    expect((await api("PUT", `/api/answers/${b.rid}/reply`, { ...reply, rid: b.rid })).status).toBe(403);
  });

  it("存在しない RID には返答できない", async () => {
    const { q, respondentPublicRaw } = await answered();
    const rid = newRid();
    const reply = await encryptReply({ qid: q.qid, rid, message: "x", respondentPublicRaw, questionKeys: q.keys });
    expect((await api("PUT", `/api/answers/${rid}/reply`, reply)).status).toBe(404);
  });
});

describe("期限切れ削除", () => {
  it("回答期限 + 保存期間を過ぎると問題・回答・返答をまとめて削除する", async () => {
    const q = await newQuestion({ expiresInHours: 1 });
    const a = await makeAnswer(q.qid, q.ecdhRaw);
    await api("POST", `/api/questions/${q.qid}/answers`, a.env);
    const reply = await encryptReply({
      qid: q.qid,
      rid: a.rid,
      message: "x",
      respondentPublicRaw: await exportPublicKey(a.answerKeys.publicKey),
      questionKeys: q.keys,
    });
    await api("PUT", `/api/answers/${a.rid}/reply`, reply);

    clock += 3600_000 + 7 * 86400_000 - 1000;
    expect(store.sweep(clock)).toBe(0);
    expect((await api("GET", `/api/answers/${a.rid}/reply`)).status).toBe(200);

    clock += 2000;
    // sweep 前でも期限後は見えない
    expect((await api("GET", `/api/questions/${q.qid}`)).status).toBe(404);
    expect(store.sweep(clock)).toBe(1);
    for (const t of ["questions", "answers", "replies"])
      expect(store.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
  });
});

describe("連投制限", () => {
  it("書き込みが上限を超えると 429", async () => {
    await new Promise((r) => server.close(r));
    store.close();
    await start({ writeLimit: 3 });
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await api("POST", "/api/questions", {})).status);
    expect(statuses).toEqual([400, 400, 400, 429]);
  });
});
