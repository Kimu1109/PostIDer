import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { KeyStore } from "../src/keystore.ts";
import {
  decryptAnswer,
  encryptAnswer,
  exportPublicKey,
  fingerprintRaw,
  generateAnswerKeys,
  generateQuestionKeys,
  newQid,
  newRid,
} from "../src/protocol.ts";

describe("KeyStore", () => {
  it("保存した設問者の鍵を開き直した後も使える", async () => {
    const qid = newQid();
    const keys = await generateQuestionKeys();
    const ecdhRaw = await exportPublicKey(keys.ecdh.publicKey);
    const fp = await fingerprintRaw(ecdhRaw, await exportPublicKey(keys.sign.publicKey));

    const store = await KeyStore.open();
    await store.putQuestion({ qid, keys, fingerprint: fp, createdAt: Date.now() });
    store.close();

    const env = await encryptAnswer({
      qid,
      rid: newRid(),
      answer: "after reopen",
      questionerEcdhPublicRaw: ecdhRaw,
      answerKeys: await generateAnswerKeys(),
    });

    const reopened = await KeyStore.open();
    const loaded = await reopened.getQuestion(qid);
    expect(loaded?.fingerprint).toBe(fp);
    expect(loaded!.keys.ecdh.privateKey.extractable).toBe(false);
    expect((await decryptAnswer(env, qid, loaded!.keys)).answer).toBe("after reopen");
    reopened.close();
  });

  it("同じIDで上書きしない", async () => {
    const store = await KeyStore.open();
    const rid = newRid();
    const rec = {
      rid,
      qid: newQid(),
      keys: await generateAnswerKeys(),
      questionerEcdhPublicRaw: new Uint8Array(65),
      questionerSignPublicRaw: new Uint8Array(65),
      fingerprint: "X",
      createdAt: 0,
    };
    await store.putAnswer(rec);
    await expect(store.putAnswer({ ...rec, fingerprint: "Y" })).rejects.toBeTruthy();
    expect((await store.getAnswer(rid))?.fingerprint).toBe("X");
    await store.deleteAnswer(rid);
    expect(await store.getAnswer(rid)).toBeUndefined();
    store.close();
  });
});
