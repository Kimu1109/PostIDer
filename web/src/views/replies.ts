// 回答者が返答を受け取る（設計書 6.3 の 5）

import { decryptReply, normalizeId, ProtocolError, RID_LENGTH, type StoredAnswer } from "@kotaepost/shared";
import { api, ApiError } from "../api.ts";
import { busy, confirmButton, errorMessage, formatDate, h, notice } from "../dom.ts";
import { keystore } from "../store.ts";
import { resend } from "./answer.ts";

export async function repliesListView(): Promise<HTMLElement> {
  const as = (await (await keystore()).listAnswers()).sort((a, b) => b.createdAt - a.createdAt);
  const input = h("input", { class: "code", placeholder: "RID（8文字）", maxlength: 12, autocomplete: "off", spellcheck: false });
  const go = h("form", { class: "row" }, input, h("button", { type: "submit" }, "開く"));
  go.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const rid = normalizeId(input.value, RID_LENGTH);
    if (rid) location.hash = `#/replies/${rid}`;
  });
  return h(
    "section",
    {},
    h("h1", {}, "自分の回答"),
    go,
    as.length === 0
      ? h("p", {}, "このブラウザから送った回答はありません。")
      : h(
          "ul",
          { class: "list" },
          ...as.map((a) =>
            h(
              "li",
              {},
              h(
                "a",
                { href: `#/replies/${a.rid}` },
                h("span", { class: "code" }, a.rid),
                h("span", { class: "muted" }, `問題 ${a.qid} ・ ${formatDate(a.createdAt)}${a.pendingEnvelope ? " ・ 未送信" : ""}`),
              ),
            ),
          ),
        ),
  );
}

export async function replyView(rid: string): Promise<HTMLElement> {
  const store = await keystore();
  const a = await store.getAnswer(rid);
  const root = h("section", {}, h("h1", {}, "返答を見る"));
  if (!a) {
    root.append(notice("error", "この回答の鍵がこのブラウザにありません。回答したときと同じブラウザで開いてください。"));
    return root;
  }
  root.append(
    h(
      "div",
      { class: "card" },
      h(
        "dl",
        { class: "board compact" },
        h("dt", {}, "RID"),
        h("dd", { class: "code" }, a.rid),
        h("dt", {}, "QID"),
        h("dd", { class: "code" }, a.qid),
        a.memo ? h("dt", {}, "自分の回答") : null,
        a.memo ? h("dd", {}, a.memo) : null,
      ),
    ),
  );
  const out = h("div", { "aria-live": "polite" });
  const reload = h("button", { type: "button" }, "更新");
  reload.addEventListener("click", busy(reload, () => load(a, out)));
  root.append(h("div", { class: "row between" }, h("h2", {}, "設問者からの返答"), reload), out);
  root.append(
    h(
      "div",
      { class: "danger-zone" },
      h("p", { class: "hint" }, "受け渡しが終わったら鍵を消してかまいません。消すと返答は二度と読めなくなります。"),
      confirmButton("この回答の鍵を消す", "本当に消す（元に戻せません）", async () => {
        await store.deleteAnswer(a.rid);
        location.hash = "#/replies";
      }),
    ),
  );
  void load(a, out);
  return root;
}

async function load(a: StoredAnswer, out: HTMLElement) {
  out.replaceChildren(h("p", { class: "muted" }, "読み込み中…"));
  if (a.pendingEnvelope) {
    const btn = h("button", { type: "button", class: "primary" }, "もう一度送信");
    const msg = h("div");
    btn.addEventListener(
      "click",
      busy(btn, async () => {
        try {
          await resend(a.rid);
          delete a.pendingEnvelope;
          await load(a, out);
        } catch (e) {
          msg.replaceChildren(notice("error", errorMessage(e)));
        }
      }),
    );
    out.replaceChildren(notice("warn", "この回答はまだ送信が完了していません。"), btn, msg);
    return;
  }
  try {
    const env = await api.getReply(a.rid);
    if (!env) {
      out.replaceChildren(h("p", {}, "まだ返答はありません。しばらくしてから「更新」を押してください。"));
      return;
    }
    const r = await decryptReply(env, {
      expectedQid: a.qid,
      expectedRid: a.rid,
      answerKeys: a.keys,
      questionerEcdhPublicRaw: a.questionerEcdhPublicRaw,
      questionerSignPublicRaw: a.questionerSignPublicRaw,
      fingerprint: a.fingerprint,
    });
    out.replaceChildren(
      notice("ok", "設問者の署名を確認しました。"),
      h("blockquote", { class: "reply-text", "data-testid": "reply" }, r.message),
      h("p", { class: "hint" }, "受け渡しは学校内の人目のある場所・時間で行ってください。氏名や連絡先は交換しなくてかまいません。"),
    );
  } catch (e) {
    if (e instanceof ApiError && (e.code === "question_not_found" || e.code === "answer_not_found")) {
      out.replaceChildren(notice("info", "この回答はサーバーから削除されました（保存期間の終了）。"));
      return;
    }
    const msg =
      e instanceof ProtocolError && e.code === "signature_invalid"
        ? "正規の設問者からの返答ではないため表示しません。"
        : errorMessage(e);
    out.replaceChildren(notice("error", msg));
  }
}
