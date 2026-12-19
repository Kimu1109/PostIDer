// 設問者の受信箱：回答の復号と返答（設計書 6.3）

import { decryptAnswer, encryptReply, formatFingerprint, ProtocolError, type StoredQuestion } from "@kotaepost/shared";
import { api, ApiError } from "../api.ts";
import { busy, confirmButton, errorMessage, formatDate, h, notice } from "../dom.ts";
import { keystore } from "../store.ts";

const MAX_REPLY_LENGTH = 1000;

export async function inboxListView(): Promise<HTMLElement> {
  const qs = (await (await keystore()).listQuestions()).sort((a, b) => b.createdAt - a.createdAt);
  return h(
    "section",
    {},
    h("h1", {}, "自分の問題"),
    qs.length === 0
      ? h("p", {}, "このブラウザで作った問題はありません。", h("a", { href: "#/new" }, "問題を作る"))
      : h(
          "ul",
          { class: "list" },
          ...qs.map((q) =>
            h(
              "li",
              {},
              h(
                "a",
                { href: `#/inbox/${q.qid}` },
                h("span", { class: "code" }, q.qid),
                h("span", { class: "muted" }, q.memo ?? formatDate(q.createdAt)),
              ),
            ),
          ),
        ),
  );
}

export async function inboxView(qid: string): Promise<HTMLElement> {
  const store = await keystore();
  const q = await store.getQuestion(qid);
  const root = h("section", {}, h("h1", {}, "受信箱"));
  if (!q) {
    root.append(notice("error", "この問題の鍵がこのブラウザにありません。問題を作ったときと同じブラウザで開いてください。"));
    return root;
  }

  root.append(
    h(
      "div",
      { class: "card" },
      h(
        "dl",
        { class: "board compact" },
        h("dt", {}, "QID"),
        h("dd", { class: "code" }, q.qid),
        h("dt", {}, "フィンガープリント"),
        h("dd", { class: "code" }, formatFingerprint(q.fingerprint)),
        q.memo ? h("dt", {}, "メモ") : null,
        q.memo ? h("dd", {}, q.memo) : null,
      ),
    ),
  );

  const listEl = h("div", { "aria-live": "polite" }, h("p", { class: "muted" }, "読み込み中…"));
  const reload = h("button", { type: "button" }, "更新");
  reload.addEventListener("click", busy(reload, () => load(q, listEl)));
  root.append(h("div", { class: "row between" }, h("h2", {}, "届いた回答"), reload), listEl);

  root.append(
    h(
      "div",
      { class: "danger-zone" },
      h("p", { class: "hint" }, "鍵を消すと、この問題の回答は二度と読めなくなります。"),
      confirmButton("この問題の鍵を消す", "本当に消す（元に戻せません）", async () => {
        await store.deleteQuestion(q.qid);
        location.hash = "#/inbox";
      }),
    ),
  );

  void load(q, listEl);
  return root;
}

async function load(q: StoredQuestion, listEl: HTMLElement) {
  try {
    const [info, { answers }] = await Promise.all([api.getQuestion(q.qid), api.listAnswers(q.qid)]);
    const status = h(
      "p",
      { class: "muted" },
      `${answers.length} / ${info.maxAnswers} 件 ・ 回答期限 ${formatDate(info.expiresAt)}${info.open ? "" : "（受付終了）"} ・ ${formatDate(info.deleteAt)} に削除`,
    );
    if (answers.length === 0) {
      listEl.replaceChildren(status, h("p", {}, "まだ回答はありません。"));
      return;
    }
    const items = await Promise.all(
      answers.map(async (env, i) => {
        try {
          const dec = await decryptAnswer(env, q.qid, q.keys);
          const replied = (await api.getReply(env.rid)) !== null;
          return answerItem(q, i + 1, env.rid, dec.answer, dec.respondentPublicRaw, replied);
        } catch (e) {
          const msg = e instanceof ProtocolError ? e.message : errorMessage(e);
          return h(
            "article",
            { class: "answer" },
            h("header", {}, `#${i + 1} `, h("span", { class: "code" }, env.rid)),
            notice("error", `この回答は表示できません：${msg}`),
          );
        }
      }),
    );
    listEl.replaceChildren(status, ...items);
  } catch (e) {
    if (e instanceof ApiError && e.code === "question_not_found") {
      listEl.replaceChildren(notice("info", "この問題はサーバーから削除されました（保存期間の終了）。"));
      return;
    }
    listEl.replaceChildren(notice("error", errorMessage(e)));
  }
}

function answerItem(
  q: StoredQuestion,
  n: number,
  rid: string,
  answer: string,
  respondentPublicRaw: Uint8Array<ArrayBuffer>,
  replied: boolean,
): HTMLElement {
  const badge = h("span", { class: replied ? "badge ok" : "badge" }, replied ? "返答済み" : "未返答");
  const text = h("textarea", {
    rows: 3,
    maxlength: MAX_REPLY_LENGTH,
    placeholder: "例：正解です。月曜の昼休みに図書室前で渡します。",
    "aria-label": `回答 #${n} への返答`,
  });
  const btn = h("button", { type: "submit", class: "primary" }, replied ? "返答を送り直す" : "返答を送る");
  const out = h("div");
  const form = h("form", { class: "reply" }, text, btn, out);
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void busy(btn, async () => {
      out.replaceChildren();
      const message = text.value.trim();
      if (!message) return;
      try {
        const env = await encryptReply({ qid: q.qid, rid, message, respondentPublicRaw, questionKeys: q.keys });
        await api.putReply(rid, env);
        badge.textContent = "返答済み";
        badge.className = "badge ok";
        btn.textContent = "返答を送り直す";
        text.value = "";
        out.append(notice("ok", "暗号化して送信しました。回答者だけが読めます。"));
      } catch (e) {
        out.append(notice("error", errorMessage(e)));
      }
    })();
  });
  return h(
    "article",
    { class: "answer" },
    h("header", {}, `#${n} `, h("span", { class: "code" }, rid), " ", badge),
    h("p", { class: "answer-text" }, answer),
    h("details", {}, h("summary", {}, "この回答者に返答する"), form),
  );
}
