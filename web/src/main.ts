import { normalizeId, QID_LENGTH, RID_LENGTH } from "@kotaepost/shared";
import { errorMessage, h, notice } from "./dom.ts";
import { answerView } from "./views/answer.ts";
import { createView } from "./views/create.ts";
import { inboxListView, inboxView } from "./views/inbox.ts";
import { replyView, repliesListView } from "./views/replies.ts";

const app = document.getElementById("app")!;

function homeView(): HTMLElement {
  const tile = (href: string, title: string, desc: string) =>
    h("a", { href, class: "tile" }, h("strong", {}, title), h("span", {}, desc));
  return h(
    "section",
    {},
    h("h1", { class: "hero" }, "コタエポスト"),
    h(
      "p",
      { class: "lead" },
      "ホワイトボードの問題に、名前を出さずに回答できます。回答と返答はこのブラウザの中で暗号化され、サーバーには暗号文だけが届きます。",
    ),
    h(
      "div",
      { class: "tiles" },
      tile("#/answer", "回答する", "ホワイトボードのQIDとフィンガープリントを使います"),
      tile("#/replies", "返答を見る", "自分が送った回答への返答を確認します"),
      tile("#/new", "問題を作る", "問題専用の鍵を作り、QIDを発行します"),
      tile("#/inbox", "受信箱", "自分の問題に届いた回答を読み、返答します"),
    ),
    h(
      "details",
      { class: "about" },
      h("summary", {}, "このサービスでの「匿名」について"),
      h(
        "ul",
        {},
        h("li", {}, "氏名・連絡先・学校アカウントは入力しません。サーバーにも保存されません。"),
        h("li", {}, "鍵はこの端末のこのブラウザだけに保存されます。ブラウザのデータを消したり、別の端末を使ったりすると、回答や返答を読めなくなります。"),
        h("li", {}, "接続した時刻や接続元は、サーバーや学校のネットワークに記録される可能性があります。"),
        h("li", {}, "受け渡しの場で誰が来たかは周囲から見えます。完全に追跡できないという意味ではありません。"),
        h("li", {}, "データは回答期限の7日後にサーバーから自動で削除されます。"),
      ),
    ),
  );
}

async function render() {
  const [, page, id] = location.hash.replace(/^#/, "").split("/");
  let view: HTMLElement;
  try {
    switch (page) {
      case "new":
        view = createView();
        break;
      case "answer":
        view = answerView(id ? normalizeId(id, QID_LENGTH) ?? undefined : undefined);
        break;
      case "inbox": {
        const qid = id && normalizeId(id, QID_LENGTH);
        view = qid ? await inboxView(qid) : await inboxListView();
        break;
      }
      case "replies": {
        const rid = id && normalizeId(id, RID_LENGTH);
        view = rid ? await replyView(rid) : await repliesListView();
        break;
      }
      default:
        view = homeView();
    }
  } catch (e) {
    view = h("section", {}, notice("error", `画面を表示できませんでした：${errorMessage(e)}`));
  }
  app.replaceChildren(view);
  document.querySelectorAll<HTMLAnchorElement>("nav a").forEach((a) => {
    a.toggleAttribute("aria-current", a.getAttribute("href") === `#/${page ?? ""}`);
  });
  window.scrollTo(0, 0);
  view.querySelector<HTMLElement>("input, textarea")?.focus();
}

window.addEventListener("hashchange", () => void render());
void render();
