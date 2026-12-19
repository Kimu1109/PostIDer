// Chromebook 上で設計書 13章「ブラウザ機能の検証」を行うページ。
// 通信はしない（CSP の connect-src 'none' で禁止している）。

import {
  KeyStore,
  ProtocolError,
  decryptAnswer,
  decryptReply,
  encryptAnswer,
  encryptReply,
  exportPublicKey,
  fingerprintRaw,
  formatFingerprint,
  fromBase64Url,
  generateAnswerKeys,
  generateQuestionKeys,
  newQid,
  newRid,
  requestPersistentStorage,
  toBase64Url,
  type Envelope,
} from "@kotaepost/shared";

const CHECK_DB = "kotaepost-check";
const STORAGE_KEY = "kotaepost-check-envelope";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

type Result = { name: string; ok: boolean; detail?: string };

async function check(name: string, fn: () => Promise<string | void>): Promise<Result> {
  try {
    const detail = await fn();
    return { name, ok: true, detail: detail ?? undefined };
  } catch (e) {
    return { name, ok: false, detail: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function expectReject(p: Promise<unknown>, code: ProtocolError["code"]) {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProtocolError && e.code === code) return;
    throw e;
  }
  throw new Error("拒否されるべきデータが受け入れられました");
}

function flipByte(b64: string, i: number) {
  const b = fromBase64Url(b64);
  b[i % b.length]! ^= 1;
  return toBase64Url(b);
}

async function runChecks(): Promise<Result[]> {
  const r: Result[] = [];
  const subtle = globalThis.crypto?.subtle;

  r.push(
    await check("安全な接続（HTTPS など）で開かれている", async () => {
      assert(window.isSecureContext, "安全なコンテキストではありません。HTTPS で開いてください");
    }),
  );
  r.push(
    await check("Web Crypto API が使える", async () => {
      assert(subtle, "crypto.subtle がありません");
    }),
  );
  r.push(
    await check("乱数を生成できる（crypto.getRandomValues）", async () => {
      const a = crypto.getRandomValues(new Uint8Array(32));
      const b = crypto.getRandomValues(new Uint8Array(32));
      assert(a.some((x, i) => x !== b[i]), "同じ乱数が出ました");
    }),
  );

  let q: Awaited<ReturnType<typeof generateQuestionKeys>> | undefined;
  r.push(
    await check("ECDH P-256 と ECDSA P-256 の鍵を作れる（秘密鍵は取り出し不可）", async () => {
      q = await generateQuestionKeys();
      assert(!q.ecdh.privateKey.extractable && !q.sign.privateKey.extractable, "秘密鍵が取り出し可能になっています");
    }),
  );
  if (!q) return r;
  const keys = q;
  const qid = newQid();
  const rid = newRid();
  const qEcdh = await exportPublicKey(keys.ecdh.publicKey);
  const qSign = await exportPublicKey(keys.sign.publicKey);
  const fp = await fingerprintRaw(qEcdh, qSign);
  r.push({ name: "フィンガープリントを計算できる", ok: true, detail: formatFingerprint(fp) });

  const a = await generateAnswerKeys();
  let answer: Envelope | undefined;
  r.push(
    await check("回答を暗号化・復号できる（ECDH + HKDF + AES-GCM）", async () => {
      answer = await encryptAnswer({ qid, rid, answer: "テスト回答 123", questionerEcdhPublicRaw: qEcdh, answerKeys: a });
      const d = await decryptAnswer(answer, qid, keys);
      assert(d.answer === "テスト回答 123", "復号結果が一致しません");
    }),
  );
  if (!answer) return r;
  const ans = answer;

  r.push(
    await check("暗号文を1バイト変えると復号に失敗する", () =>
      expectReject(decryptAnswer({ ...ans, ct: flipByte(ans.ct, 2) }, qid, keys), "decrypt_failed"),
    ),
  );
  r.push(
    await check("別の問題（QID）として開くと復号に失敗する", () =>
      expectReject(decryptAnswer(ans, newQid(), keys), "decrypt_failed"),
    ),
  );
  r.push(
    await check("別の回答（RID）に差し替えると復号に失敗する", () =>
      expectReject(decryptAnswer({ ...ans, rid: newRid() }, qid, keys), "decrypt_failed"),
    ),
  );

  let reply: Envelope | undefined;
  const replyInput = {
    expectedQid: qid,
    expectedRid: rid,
    answerKeys: a,
    questionerEcdhPublicRaw: qEcdh,
    questionerSignPublicRaw: qSign,
    fingerprint: fp,
  };
  r.push(
    await check("返答に署名して暗号化し、検証して復号できる（ECDSA）", async () => {
      reply = await encryptReply({
        qid,
        rid,
        message: "正解です",
        respondentPublicRaw: await exportPublicKey(a.publicKey),
        questionKeys: keys,
      });
      const d = await decryptReply(reply, replyInput);
      assert(d.message === "正解です", "復号結果が一致しません");
    }),
  );
  if (reply) {
    const rep = reply;
    r.push(
      await check("改変された返答は署名検証で拒否される", () =>
        expectReject(decryptReply({ ...rep, ct: flipByte(rep.ct, 4) }, replyInput), "signature_invalid"),
      ),
    );
  }

  r.push(
    await check("IndexedDB に秘密鍵を保存して読み戻せる", async () => {
      const store = await KeyStore.open(CHECK_DB);
      try {
        const tmp = newQid();
        await store.putQuestion({ qid: tmp, keys, fingerprint: fp, createdAt: Date.now() });
        const loaded = await store.getQuestion(tmp);
        assert(loaded, "読み戻せませんでした");
        const d = await decryptAnswer(
          await encryptAnswer({ qid: tmp, rid, answer: "ok", questionerEcdhPublicRaw: qEcdh, answerKeys: a }),
          tmp,
          loaded.keys,
        );
        assert(d.answer === "ok", "読み戻した鍵で復号できません");
        await store.deleteQuestion(tmp);
      } finally {
        store.close();
      }
    }),
  );

  return r;
}

function render(list: HTMLUListElement, results: Result[]) {
  list.replaceChildren(
    ...results.map((res) => {
      const li = document.createElement("li");
      li.className = res.ok ? "ok" : "ng";
      li.textContent = res.name;
      if (res.detail) {
        const d = document.createElement("span");
        d.className = "detail";
        d.textContent = res.detail;
        li.append(d);
      }
      return li;
    }),
  );
  const ng = results.filter((x) => !x.ok).length;
  const li = document.createElement("li");
  li.className = ng ? "summary-ng" : "summary-ok";
  li.textContent = ng ? `${ng} 件の項目が失敗しました。画面を記録して共有してください。` : "すべて成功しました。";
  list.append(li);
  document.body.dataset.checkDone = ng ? "fail" : "pass";
}

function setStatus(text: string, ok?: boolean) {
  const el = $("persist-status");
  el.textContent = text;
  el.className = ok === undefined ? "" : ok ? "summary-ok" : "summary-ng";
}

async function saveTestKey() {
  const keys = await generateQuestionKeys();
  const qid = newQid();
  const qEcdh = await exportPublicKey(keys.ecdh.publicKey);
  const fp = await fingerprintRaw(qEcdh, await exportPublicKey(keys.sign.publicKey));
  const env = await encryptAnswer({
    qid,
    rid: newRid(),
    answer: `保存日時 ${new Date().toLocaleString("ja-JP")}`,
    questionerEcdhPublicRaw: qEcdh,
    answerKeys: await generateAnswerKeys(),
  });
  const store = await KeyStore.open(CHECK_DB);
  try {
    for (const old of await store.listQuestions()) await store.deleteQuestion(old.qid);
    await store.putQuestion({ qid, keys, fingerprint: fp, createdAt: Date.now() });
  } finally {
    store.close();
  }
  // 暗号文はサーバーの代わりに localStorage に置く（暗号文なので見られても問題ない）
  localStorage.setItem(STORAGE_KEY, JSON.stringify(env));
  const persisted = await requestPersistentStorage();
  const note =
    persisted === true
      ? "（ブラウザが保存領域の保護を許可しました）"
      : persisted === false
        ? "（ブラウザは保存領域の保護を許可しませんでした。容量不足時に消える可能性があります）"
        : "";
  setStatus(`保存しました${note}。ブラウザやChromebookを再起動してから「保存した鍵で復号」を押してください。`, true);
}

async function loadTestKey() {
  const raw = localStorage.getItem(STORAGE_KEY);
  const store = await KeyStore.open(CHECK_DB);
  try {
    const [q] = await store.listQuestions();
    if (!raw || !q) {
      setStatus("保存されたテストデータが見つかりません。ブラウザデータが消えたか、まだ保存していません。", false);
      return;
    }
    const env = JSON.parse(raw) as Envelope;
    const d = await decryptAnswer(env, q.qid, q.keys);
    setStatus(`復号できました：「${d.answer}」。鍵は保存されたまま残っています。`, true);
  } catch (e) {
    setStatus(`復号に失敗しました：${e instanceof Error ? e.message : String(e)}`, false);
  } finally {
    store.close();
  }
}

async function clearTestKey() {
  localStorage.removeItem(STORAGE_KEY);
  const store = await KeyStore.open(CHECK_DB);
  try {
    for (const q of await store.listQuestions()) await store.deleteQuestion(q.qid);
  } finally {
    store.close();
  }
  setStatus("テストデータを消しました。");
}

function wire(id: string, fn: () => Promise<void>) {
  const btn = $<HTMLButtonElement>(id);
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await fn();
    } catch (e) {
      setStatus(`エラー：${e instanceof Error ? e.message : String(e)}`, false);
    } finally {
      btn.disabled = false;
    }
  });
}

wire("run", async () => render($<HTMLUListElement>("results"), await runChecks()));
wire("save", saveTestKey);
wire("load", loadTestKey);
wire("clear", clearTestKey);

$("env").textContent = [
  `User-Agent: ${navigator.userAgent}`,
  `安全なコンテキスト: ${window.isSecureContext ? "はい" : "いいえ"}`,
  `URL: ${location.origin}`,
].join("\n");
