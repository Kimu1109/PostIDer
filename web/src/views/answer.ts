// 回答する（設計書 6.2）

import {
  encryptAnswer,
  fingerprintMatches,
  fingerprintRaw,
  fromBase64Url,
  generateAnswerKeys,
  newRid,
  normalizeId,
  QID_LENGTH,
  requestPersistentStorage,
  type StoredAnswer,
} from "@kotaepost/shared";
import { api, ApiError, NetworkError, type QuestionInfo } from "../api.ts";
import { busy, errorMessage, formatDate, h, notice } from "../dom.ts";
import { keystore } from "../store.ts";

const MAX_ANSWER_LENGTH = 1000;

export function answerView(initialQid?: string): HTMLElement {
  const root = h("section", {}, h("h1", {}, "回答する"));
  const step = h("div");
  root.append(step);
  step.append(qidStep(step, initialQid));
  return root;
}

function qidStep(container: HTMLElement, initialQid?: string): HTMLElement {
  const input = h("input", {
    id: "qid",
    class: "code",
    autocomplete: "off",
    autocapitalize: "characters",
    spellcheck: false,
    maxlength: 12,
    placeholder: "例：7K3QXM2P",
    value: initialQid ?? "",
  });
  const btn = h("button", { type: "submit", class: "primary" }, "次へ");
  const out = h("div");
  const form = h(
    "form",
    { class: "card" },
    h("label", { for: "qid" }, "ホワイトボードの問題ID（QID）"),
    input,
    btn,
    out,
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void busy(btn, async () => {
      out.replaceChildren();
      const qid = normalizeId(input.value, QID_LENGTH);
      if (!qid) {
        out.append(notice("error", "QID は8文字です。ホワイトボードの表記を確認してください"));
        return;
      }
      try {
        const info = await api.getQuestion(qid);
        container.replaceChildren(await fingerprintStep(container, info));
      } catch (e) {
        out.append(notice("error", errorMessage(e)));
      }
    })();
  });
  return form;
}

async function fingerprintStep(container: HTMLElement, info: QuestionInfo): Promise<HTMLElement> {
  const ecdhRaw = fromBase64Url(info.ecdhPub);
  const signRaw = fromBase64Url(info.signPub);
  const fp = await fingerprintRaw(ecdhRaw, signRaw);

  const head = h(
    "p",
    {},
    "問題ID ",
    h("strong", { class: "code" }, info.qid),
    ` ／ 回答期限 ${formatDate(info.expiresAt)}`,
  );
  if (!info.open) {
    return h(
      "div",
      { class: "card" },
      head,
      notice(
        "error",
        info.expiresAt <= Date.now() ? "この問題は回答期限を過ぎています。" : "この問題は回答数の上限に達しました。",
      ),
    );
  }

  const input = h("input", {
    id: "fp",
    class: "code",
    autocomplete: "off",
    autocapitalize: "characters",
    spellcheck: false,
    maxlength: 30,
    placeholder: "XXXXX-XXXXX-XXXXX-XXXXX",
  });
  const status = h("div", { "aria-live": "polite" });
  const btn = h("button", { type: "submit", class: "primary" }, "照合する");
  const form = h(
    "form",
    { class: "card" },
    head,
    h("label", { for: "fp" }, "ホワイトボードに書かれたフィンガープリント"),
    input,
    h(
      "p",
      { class: "hint" },
      "ホワイトボードの値を見ながら入力してください。本物の設問者の鍵であることを確かめるためのもので、一致しないと回答できません。",
    ),
    btn,
    status,
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    status.replaceChildren();
    if (!fingerprintMatches(input.value, fp)) {
      status.append(
        notice(
          "error",
          "一致しません。入力ミスがないか確認してください。何度確かめても一致しない場合は、偽のサーバーや書き間違いの可能性があるので、回答を送らないでください。",
        ),
      );
      return;
    }
    container.replaceChildren(composeStep(container, info, ecdhRaw, signRaw, fp));
  });
  return form;
}

function composeStep(
  container: HTMLElement,
  info: QuestionInfo,
  ecdhRaw: Uint8Array<ArrayBuffer>,
  signRaw: Uint8Array<ArrayBuffer>,
  fp: string,
): HTMLElement {
  const text = h("textarea", { id: "answer", rows: 4, maxlength: MAX_ANSWER_LENGTH, required: true });
  const btn = h("button", { type: "submit", class: "primary" }, "暗号化して送信");
  const out = h("div");
  const form = h(
    "form",
    { class: "card" },
    notice("ok", "フィンガープリントが一致しました。"),
    h("p", {}, "問題ID ", h("strong", { class: "code" }, info.qid)),
    h("label", { for: "answer" }, "回答"),
    text,
    h("p", { class: "hint" }, "回答はこのブラウザの中で暗号化されてから送信されます。氏名や連絡先は書かないでください。"),
    btn,
    out,
  );
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void busy(btn, async () => {
      out.replaceChildren();
      const answer = text.value.trim();
      if (!answer) return;
      try {
        const rec = await createAndSend(info.qid, answer, ecdhRaw, signRaw, fp);
        container.replaceChildren(sentView(rec.rid));
      } catch (e) {
        if (e instanceof PendingError) {
          container.replaceChildren(pendingView(e.rid, e.message));
          return;
        }
        out.append(notice("error", errorMessage(e)));
      }
    })();
  });
  return form;
}

class PendingError extends Error {
  readonly rid: string;
  constructor(rid: string, message: string) {
    super(message);
    this.rid = rid;
  }
}

/**
 * 鍵と暗号文を先にブラウザへ保存してから送信する。
 * 通信に失敗しても鍵を失わず、同じ暗号文で再送できる（サーバーは同じ内容の再送を重複として扱う）。
 */
async function createAndSend(
  qid: string,
  answer: string,
  ecdhRaw: Uint8Array<ArrayBuffer>,
  signRaw: Uint8Array<ArrayBuffer>,
  fp: string,
): Promise<StoredAnswer> {
  const store = await keystore();
  for (let attempt = 0; attempt < 5; attempt++) {
    const keys = await generateAnswerKeys();
    const rid = newRid();
    const env = await encryptAnswer({ qid, rid, answer, questionerEcdhPublicRaw: ecdhRaw, answerKeys: keys });
    const rec: StoredAnswer = {
      rid,
      qid,
      keys,
      questionerEcdhPublicRaw: ecdhRaw,
      questionerSignPublicRaw: signRaw,
      fingerprint: fp,
      createdAt: Date.now(),
      pendingEnvelope: env,
      memo: answer,
    };
    try {
      await store.putAnswer(rec);
    } catch {
      continue; // 手元で RID が重なった
    }
    await requestPersistentStorage();
    try {
      await api.postAnswer(qid, env);
    } catch (e) {
      if (e instanceof ApiError && e.code === "rid_conflict") {
        await store.deleteAnswer(rid);
        continue; // サーバーで RID が重なった。作り直す
      }
      if (e instanceof NetworkError || (e instanceof ApiError && (e.status >= 500 || e.status === 429))) {
        throw new PendingError(rid, errorMessage(e));
      }
      await store.deleteAnswer(rid);
      throw e;
    }
    delete rec.pendingEnvelope;
    await store.updateAnswer(rec);
    return rec;
  }
  throw new Error("RID を作れませんでした。もう一度送信してください");
}

/** 保存済みの未送信回答を再送する */
export async function resend(rid: string): Promise<void> {
  const store = await keystore();
  const rec = await store.getAnswer(rid);
  if (!rec?.pendingEnvelope) return;
  await api.postAnswer(rec.qid, rec.pendingEnvelope);
  delete rec.pendingEnvelope;
  await store.updateAnswer(rec);
}

function sentView(rid: string): HTMLElement {
  return h(
    "div",
    { class: "card" },
    notice("ok", "回答を送信しました。"),
    h("dl", { class: "board" }, h("dt", {}, "あなたの回答ID（RID）"), h("dd", { class: "code big", "data-testid": "rid" }, rid)),
    h("p", {}, "RID を控えておいてください。設問者からの返答は「返答を見る」から確認できます。"),
    notice(
      "warn",
      "返答を読むには、この端末の同じブラウザ（同じプロフィール）が必要です。ブラウザのデータを消すと返答を読めなくなります。",
    ),
    h("a", { href: `#/replies/${rid}`, class: "button primary" }, "返答を見る"),
  );
}

function pendingView(rid: string, reason: string): HTMLElement {
  const out = h("div");
  const btn = h("button", { type: "button", class: "primary" }, "もう一度送信");
  btn.addEventListener(
    "click",
    busy(btn, async () => {
      out.replaceChildren();
      try {
        await resend(rid);
        btn.closest(".card")!.replaceWith(sentView(rid));
      } catch (e) {
        out.append(notice("error", errorMessage(e)));
      }
    }),
  );
  return h(
    "div",
    { class: "card" },
    notice("error", `送信を完了できませんでした：${reason}`),
    h("p", {}, "暗号化した回答と鍵はこのブラウザに保存してあります。通信が戻ったら再送してください。"),
    h("dl", { class: "board" }, h("dt", {}, "回答ID（RID）"), h("dd", { class: "code big" }, rid)),
    btn,
    out,
  );
}
