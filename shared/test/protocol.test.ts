import { describe, expect, it } from "vitest";
import {
  ProtocolError,
  decryptAnswer,
  decryptReply,
  encryptAnswer,
  encryptReply,
  exportPublicKey,
  fingerprintMatches,
  fingerprintRaw,
  formatFingerprint,
  generateAnswerKeys,
  generateQuestionKeys,
  newQid,
  newRid,
  normalizeId,
  QID_LENGTH,
  RID_LENGTH,
  type Envelope,
} from "../src/protocol.ts";
import { fromBase64Url, toBase64Url } from "../src/encoding.ts";

async function setup() {
  const qid = newQid();
  const rid = newRid();
  const q = await generateQuestionKeys();
  const qEcdh = await exportPublicKey(q.ecdh.publicKey);
  const qSign = await exportPublicKey(q.sign.publicKey);
  const fp = await fingerprintRaw(qEcdh, qSign);
  const a = await generateAnswerKeys();
  return { qid, rid, q, qEcdh, qSign, fp, a };
}

/** base64url フィールドの1バイトを反転させる */
function flip(field: string, index = 0): string {
  const b = fromBase64Url(field);
  b[index % b.length]! ^= 0x01;
  return toBase64Url(b);
}

async function expectCode(p: Promise<unknown>, code: ProtocolError["code"]) {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof ProtocolError && e.code === code);
}

describe("ID とフィンガープリント", () => {
  it("QID と RID は Crockford Base32 の決まった長さ", () => {
    for (let i = 0; i < 50; i++) {
      expect(newQid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
      expect(newRid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
    }
  });

  it("手入力の揺れを正規化する", () => {
    expect(normalizeId("abcd-efgo", QID_LENGTH)).toBe("ABCDEFG0");
    expect(normalizeId("1234 5678 9abc defi", RID_LENGTH)).toBe("123456789ABCDEF1");
    expect(normalizeId("ABC", QID_LENGTH)).toBeNull();
    expect(normalizeId("ABCDEFGU", QID_LENGTH)).toBeNull();
  });

  it("フィンガープリントは100bit（20文字）で、鍵が違えば変わる", async () => {
    const s1 = await setup();
    const s2 = await setup();
    expect(s1.fp).toHaveLength(20);
    expect(formatFingerprint(s1.fp)).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    expect(s1.fp).not.toBe(s2.fp);
    // ECDH 鍵だけ、署名鍵だけを差し替えても変わる
    expect(await fingerprintRaw(s2.qEcdh, s1.qSign)).not.toBe(s1.fp);
    expect(await fingerprintRaw(s1.qEcdh, s2.qSign)).not.toBe(s1.fp);
  });

  it("掲示値との照合は小文字・ハイフン・O/0 の揺れを許し、1文字違いは拒否する", async () => {
    const { fp } = await setup();
    const posted = formatFingerprint(fp).toLowerCase().replace(/0/g, "o");
    expect(fingerprintMatches(posted, fp)).toBe(true);
    const wrong = (fp[0] === "A" ? "B" : "A") + fp.slice(1);
    expect(fingerprintMatches(wrong, fp)).toBe(false);
    expect(fingerprintMatches(fp.slice(0, 19), fp)).toBe(false);
  });
});

describe("回答（回答者 → 設問者）", () => {
  it("暗号化した回答を設問者が復号できる", async () => {
    const s = await setup();
    const env = await encryptAnswer({
      qid: s.qid,
      rid: s.rid,
      answer: "42 cm（単位あり）🙂",
      questionerEcdhPublicRaw: s.qEcdh,
      answerKeys: s.a,
    });
    expect(JSON.stringify(env)).not.toContain("42 cm");
    const r = await decryptAnswer(env, s.qid, s.q);
    expect(r.answer).toBe("42 cm（単位あり）🙂");
    expect(r.respondentPublicRaw).toEqual(await exportPublicKey(s.a.publicKey));
  });

  it("同じ回答でも毎回 salt・IV・暗号文が変わる", async () => {
    const s = await setup();
    const input = { qid: s.qid, rid: s.rid, answer: "same", questionerEcdhPublicRaw: s.qEcdh, answerKeys: s.a };
    const e1 = await encryptAnswer(input);
    const e2 = await encryptAnswer(input);
    expect(e1.salt).not.toBe(e2.salt);
    expect(e1.iv).not.toBe(e2.iv);
    expect(e1.ct).not.toBe(e2.ct);
  });

  describe("改変・差し替えは拒否される", async () => {
    const s = await setup();
    const env = await encryptAnswer({
      qid: s.qid,
      rid: s.rid,
      answer: "secret",
      questionerEcdhPublicRaw: s.qEcdh,
      answerKeys: s.a,
    });
    const cases: [string, Envelope, string?][] = [
      ["暗号文の1バイト改変", { ...env, ct: flip(env.ct, 3) }],
      ["認証タグの改変", { ...env, ct: flip(env.ct, fromBase64Url(env.ct).length - 1) }],
      ["IV の改変", { ...env, iv: flip(env.iv) }],
      ["salt の改変", { ...env, salt: flip(env.salt) }],
      ["RID の差し替え", { ...env, rid: newRid() }],
      ["別の問題（QID）として開く", env, newQid()],
    ];
    for (const [name, e, qid] of cases) {
      it(name, () => expectCode(decryptAnswer(e, qid ?? s.qid, s.q), "decrypt_failed"));
    }

    it("回答者の公開鍵の差し替え", async () => {
      const other = await generateAnswerKeys();
      const epk = toBase64Url(await exportPublicKey(other.publicKey));
      await expectCode(decryptAnswer({ ...env, epk }, s.qid, s.q), "decrypt_failed");
    });

    it("別の設問者の鍵では読めない", async () => {
      const other = await generateQuestionKeys();
      await expectCode(decryptAnswer(env, s.qid, other), "decrypt_failed");
    });

    it("メッセージ種別の差し替え", () =>
      expectCode(decryptAnswer({ ...env, type: "reply" }, s.qid, s.q), "malformed"));

    it("未知のバージョン", () =>
      expectCode(decryptAnswer({ ...env, v: 2 as never }, s.qid, s.q), "version_unsupported"));

    it("壊れた公開鍵", () => expectCode(decryptAnswer({ ...env, epk: "AAAA" }, s.qid, s.q), "malformed"));
  });
});

describe("返答（設問者 → 回答者）", () => {
  async function roundTrip() {
    const s = await setup();
    const ans = await encryptAnswer({
      qid: s.qid,
      rid: s.rid,
      answer: "x",
      questionerEcdhPublicRaw: s.qEcdh,
      answerKeys: s.a,
    });
    const { respondentPublicRaw } = await decryptAnswer(ans, s.qid, s.q);
    const reply = await encryptReply({
      qid: s.qid,
      rid: s.rid,
      message: "正解です。月曜の昼休みに図書室前で。",
      respondentPublicRaw,
      questionKeys: s.q,
    });
    const input = {
      expectedQid: s.qid,
      expectedRid: s.rid,
      answerKeys: s.a,
      questionerEcdhPublicRaw: s.qEcdh,
      questionerSignPublicRaw: s.qSign,
      fingerprint: s.fp,
    };
    return { s, reply, input };
  }

  it("署名を検証して復号できる", async () => {
    const { reply, input } = await roundTrip();
    expect(JSON.stringify(reply)).not.toContain("図書室");
    expect((await decryptReply(reply, input)).message).toBe("正解です。月曜の昼休みに図書室前で。");
  });

  it("暗号文を改変すると署名検証で拒否される", async () => {
    const { reply, input } = await roundTrip();
    await expectCode(decryptReply({ ...reply, ct: flip(reply.ct, 5) }, input), "signature_invalid");
    await expectCode(decryptReply({ ...reply, salt: flip(reply.salt) }, input), "signature_invalid");
    await expectCode(decryptReply({ ...reply, sig: flip(reply.sig!) }, input), "signature_invalid");
  });

  it("別の RID・QID 宛てとして開くと拒否される", async () => {
    const { reply, input } = await roundTrip();
    await expectCode(decryptReply(reply, { ...input, expectedRid: newRid() }), "signature_invalid");
    await expectCode(decryptReply(reply, { ...input, expectedQid: newQid() }), "signature_invalid");
  });

  it("偽の設問者が署名した返答は拒否される", async () => {
    const { s, input } = await roundTrip();
    const attacker = await generateQuestionKeys();
    // 攻撃者は本物の ECDH 公開鍵を知っているが、署名鍵は自分のものしか持たない
    const forged = await encryptReply({
      qid: s.qid,
      rid: s.rid,
      message: "偽の案内",
      respondentPublicRaw: await exportPublicKey(s.a.publicKey),
      questionKeys: { ecdh: attacker.ecdh, sign: attacker.sign },
    });
    await expectCode(decryptReply(forged, input), "signature_invalid");
  });

  it("サーバーが設問者の鍵をすり替えるとフィンガープリント不一致で拒否される", async () => {
    const { reply, input } = await roundTrip();
    const attacker = await generateQuestionKeys();
    const fakeSign = await exportPublicKey(attacker.sign.publicKey);
    await expectCode(decryptReply(reply, { ...input, questionerSignPublicRaw: fakeSign }), "fingerprint_mismatch");
  });

  it("回答を返答として、返答を回答として扱えない", async () => {
    const { s, reply, input } = await roundTrip();
    await expectCode(decryptReply({ ...reply, type: "answer" }, input), "malformed");
    await expectCode(decryptAnswer(reply, s.qid, s.q), "malformed");
  });
});
