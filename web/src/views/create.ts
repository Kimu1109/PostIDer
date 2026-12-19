// 問題を作る（設計書 6.1）

import {
  exportPublicKey,
  fingerprintRaw,
  formatFingerprint,
  generateQuestionKeys,
  requestPersistentStorage,
  toBase64Url,
} from "@kotaepost/shared";
import { api } from "../api.ts";
import { busy, errorMessage, formatDate, h, notice } from "../dom.ts";
import { keystore } from "../store.ts";

const DEADLINES: [string, number][] = [
  ["1時間", 1],
  ["3時間", 3],
  ["今日中（12時間）", 12],
  ["1日", 24],
  ["2日", 48],
  ["3日", 72],
  ["1週間", 168],
  ["2週間", 336],
];

export function createView(): HTMLElement {
  const deadline = h(
    "select",
    { id: "deadline" },
    ...DEADLINES.map(([label, hours]) => h("option", { value: hours, selected: hours === 48 }, label)),
  );
  const maxAnswers = h("input", { id: "max", type: "number", min: 1, max: 100, value: 30, inputmode: "numeric" });
  const memo = h("textarea", {
    id: "memo",
    rows: 3,
    maxlength: 500,
    placeholder: "例：数学の問題 第1問（答え 42）",
  });
  const submit = h("button", { type: "submit", class: "primary" }, "問題を作る");
  const out = h("div");

  const form = h(
    "form",
    { class: "card" },
    h("label", { for: "deadline" }, "回答期限"),
    deadline,
    h("label", { for: "max" }, "受け付ける回答数の上限"),
    maxAnswers,
    h("label", { for: "memo" }, "自分用メモ（任意）"),
    memo,
    h("p", { class: "hint" }, "メモはこのブラウザの中だけに保存され、サーバーには送られません。問題文はホワイトボードに書いてください。"),
    submit,
  );

  form.addEventListener(
    "submit",
    (ev) => {
      ev.preventDefault();
      void busy(submit, async () => {
        out.replaceChildren();
        const max = Number(maxAnswers.value);
        if (!Number.isInteger(max) || max < 1 || max > 100) {
          out.append(notice("error", "回答数の上限は 1〜100 で入力してください"));
          return;
        }
        try {
          const keys = await generateQuestionKeys();
          const ecdhRaw = await exportPublicKey(keys.ecdh.publicKey);
          const signRaw = await exportPublicKey(keys.sign.publicKey);
          const fp = await fingerprintRaw(ecdhRaw, signRaw);
          const created = await api.createQuestion({
            ecdhPub: toBase64Url(ecdhRaw),
            signPub: toBase64Url(signRaw),
            expiresInHours: Number(deadline.value),
            maxAnswers: max,
          });
          if (created.fingerprint !== fp) throw new Error("サーバーが返したフィンガープリントが一致しません");
          await (await keystore()).putQuestion({
            qid: created.qid,
            keys,
            fingerprint: fp,
            createdAt: Date.now(),
            memo: memo.value.trim() || undefined,
          });
          await requestPersistentStorage();
          form.hidden = true;
          out.append(result(created.qid, fp, created.expiresAt, created.deleteAt));
        } catch (e) {
          out.append(notice("error", errorMessage(e)));
        }
      })();
    },
  );

  return h(
    "section",
    {},
    h("h1", {}, "問題を作る"),
    h("p", {}, "この問題専用の鍵をブラウザの中で作ります。秘密鍵はサーバーに送られず、このブラウザだけに保存されます。"),
    form,
    out,
  );
}

function result(qid: string, fp: string, expiresAt: number, deleteAt: number) {
  return h(
    "div",
    { class: "card" },
    notice("ok", "問題を作りました。次の内容をホワイトボードに書いてください。"),
    h(
      "dl",
      { class: "board" },
      h("dt", {}, "問題ID（QID）"),
      h("dd", { class: "code big", "data-testid": "qid" }, qid),
      h("dt", {}, "フィンガープリント"),
      h("dd", { class: "code big", "data-testid": "fingerprint" }, formatFingerprint(fp)),
      h("dt", {}, "回答期限"),
      h("dd", {}, formatDate(expiresAt)),
    ),
    h(
      "p",
      { class: "hint" },
      "あわせて問題文・回答の形式・このサイトの案内も書いてください。氏名や連絡先は書かないでください。",
    ),
    notice(
      "warn",
      "回答を読むには、この端末の同じブラウザ（同じプロフィール）が必要です。ブラウザのデータを消すと復号できなくなります。",
    ),
    h("p", { class: "hint" }, `データは ${formatDate(deleteAt)} にサーバーから自動で削除されます。`),
    h("a", { href: `#/inbox/${qid}`, class: "button primary" }, "この問題の受信箱を開く"),
  );
}
