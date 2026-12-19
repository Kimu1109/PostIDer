// コタエポスト 暗号プロトコル v1
//
// 設計書 5章・7章・8章の実装。Web Crypto API のみを使う。
//
//   鍵共有       ECDH P-256
//   鍵導出       HKDF-SHA-256（メッセージごとにランダム salt）
//   暗号化       AES-GCM 256bit / 96bit IV / 128bit タグ
//   返答の署名   ECDSA P-256 / SHA-256
//
// 正規化ルール（変更する場合は PROTOCOL_VERSION を上げる）:
//   - 公開鍵は非圧縮形式の raw（65バイト）で扱う。
//   - 鍵ID = SHA-256(raw公開鍵)。
//   - AAD = lengthPrefixed([ "kotaepost/v1", type, qid, rid, 送信側鍵ID, 受信側鍵ID ])。
//   - HKDF info = lengthPrefixed([ "kotaepost/v1/aes-gcm-key" ]) || AAD。
//   - 返答の署名対象 = lengthPrefixed([ "kotaepost/v1/reply-signature", AAD, salt, iv, ciphertext ])。
//   - フィンガープリント = SHA-256(lengthPrefixed([ "kotaepost/v1/fingerprint", ECDH公開鍵, ECDSA公開鍵 ])) の先頭50bit を
//     Crockford Base32 で10文字にし、5文字ずつ区切る。

import {
  type Bytes,
  bytesEqual,
  concatBytes,
  crockfordEncode,
  fromBase64Url,
  group,
  isCrockford,
  lengthPrefixed,
  normalizeCrockford,
  randomBytes,
  toBase64Url,
  utf8,
} from "./encoding.ts";

export const PROTOCOL_VERSION = 1;
const LABEL = "kotaepost/v1";

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

/** フィンガープリントのビット数。短期・小規模の運用を前提に、手書きしやすい10文字（50bit）にする（キムさんの判断）。 */
export const FINGERPRINT_BITS = 50;
/** QID は公開ID。短く手書きしやすいことを優先する（衝突はサーバーで再生成）。 */
export const QID_LENGTH = 8;
/** RID は回答者が控えるID。手書きしやすいよう QID と同じ8文字（40bit）。衝突時はサーバーが 409 を返すので作り直す。 */
export const RID_LENGTH = 8;

export type MessageType = "answer" | "reply";

export type ProtocolErrorCode =
  | "decrypt_failed"
  | "signature_invalid"
  | "malformed"
  | "version_unsupported"
  | "fingerprint_mismatch";

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  constructor(code: ProtocolErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "ProtocolError";
  }
}

const subtle = () => globalThis.crypto.subtle;

// ---------------------------------------------------------------- 鍵

export interface QuestionKeys {
  ecdh: CryptoKeyPair;
  sign: CryptoKeyPair;
}

/** 設問者の問題専用鍵。秘密鍵はエクスポート不可で生成する。 */
export async function generateQuestionKeys(): Promise<QuestionKeys> {
  const [ecdh, sign] = await Promise.all([
    subtle().generateKey(ECDH, false, ["deriveBits"]),
    subtle().generateKey(ECDSA, false, ["sign", "verify"]),
  ]);
  return { ecdh, sign };
}

/** 回答者の回答ごとの使い捨て鍵。 */
export async function generateAnswerKeys(): Promise<CryptoKeyPair> {
  return subtle().generateKey(ECDH, false, ["deriveBits"]);
}

export async function exportPublicKey(key: CryptoKey): Promise<Bytes> {
  return new Uint8Array(await subtle().exportKey("raw", key));
}

function assertRawPoint(raw: Bytes) {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new ProtocolError("malformed", "公開鍵の形式が不正です");
}

export async function importEcdhPublicKey(raw: Bytes): Promise<CryptoKey> {
  assertRawPoint(raw);
  return subtle().importKey("raw", raw, ECDH, true, []);
}

export async function importVerifyKey(raw: Bytes): Promise<CryptoKey> {
  assertRawPoint(raw);
  return subtle().importKey("raw", raw, ECDSA, true, ["verify"]);
}

async function sha256(data: Bytes): Promise<Bytes> {
  return new Uint8Array(await subtle().digest("SHA-256", data));
}

export const keyId = sha256;

// ---------------------------------------------------------------- フィンガープリント・ID

/** 区切りなしの10文字。比較にはこちらを使う。 */
export async function fingerprintRaw(ecdhPublicRaw: Bytes, signPublicRaw: Bytes): Promise<string> {
  assertRawPoint(ecdhPublicRaw);
  assertRawPoint(signPublicRaw);
  const digest = await sha256(lengthPrefixed([`${LABEL}/fingerprint`, ecdhPublicRaw, signPublicRaw]));
  return crockfordEncode(digest, FINGERPRINT_BITS);
}

/** 表示・掲示用（例: 7K3QX-M2P9A-...）。 */
export function formatFingerprint(raw: string): string {
  return group(raw, 5);
}

/** 掲示された文字列と計算値を比較する。手書きの揺れ（小文字・O/0・I/1・ハイフン）は吸収する。 */
export function fingerprintMatches(posted: string, computedRaw: string): boolean {
  const p = normalizeCrockford(posted);
  if (!isCrockford(p) || p.length !== computedRaw.length) return false;
  return bytesEqual(utf8.encode(p), utf8.encode(computedRaw));
}

/** Crockford Base32 のランダムID。 */
export function randomId(length: number): string {
  return crockfordEncode(randomBytes(Math.ceil((length * 5) / 8)), length * 5);
}

export const newQid = () => randomId(QID_LENGTH);
export const newRid = () => randomId(RID_LENGTH);

export function normalizeId(input: string, length: number): string | null {
  const s = normalizeCrockford(input);
  return s.length === length && isCrockford(s) ? s : null;
}

// ---------------------------------------------------------------- メッセージ

/** サーバーに保存・送信する暗号メッセージ（JSON）。 */
export interface Envelope {
  v: typeof PROTOCOL_VERSION;
  type: MessageType;
  qid: string;
  rid: string;
  /** answer: 回答者の使い捨て公開鍵。reply: 省略（回答者は設問者の公開鍵を既に持つ） */
  epk?: string;
  salt: string;
  iv: string;
  ct: string;
  /** reply のみ: 設問者の ECDSA 署名（IEEE P1363 形式 r||s） */
  sig?: string;
}

export interface AnswerPlaintext {
  qid: string;
  answer: string;
}

export interface ReplyPlaintext {
  message: string;
}

async function buildAad(type: MessageType, qid: string, rid: string, senderRaw: Bytes, recipientRaw: Bytes) {
  return lengthPrefixed([LABEL, type, qid, rid, await keyId(senderRaw), await keyId(recipientRaw)]);
}

async function deriveAesKey(privateKey: CryptoKey, publicKey: CryptoKey, salt: Bytes, aad: Bytes) {
  const shared = await subtle().deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256);
  const ikm = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: concatBytes(lengthPrefixed([`${LABEL}/aes-gcm-key`]), aad) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function seal(key: CryptoKey, iv: Bytes, aad: Bytes, plaintext: Bytes) {
  return new Uint8Array(
    await subtle().encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, plaintext),
  );
}

async function open(key: CryptoKey, iv: Bytes, aad: Bytes, ct: Bytes) {
  try {
    return new Uint8Array(
      await subtle().decrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, key, ct),
    );
  } catch {
    throw new ProtocolError("decrypt_failed", "暗号文が壊れているか、別の鍵・問題のデータです");
  }
}

function replySignedData(aad: Bytes, salt: Bytes, iv: Bytes, ct: Bytes) {
  return lengthPrefixed([`${LABEL}/reply-signature`, aad, salt, iv, ct]);
}

function decodeField(env: Envelope, field: "epk" | "salt" | "iv" | "ct" | "sig"): Bytes {
  const v = env[field];
  if (typeof v !== "string") throw new ProtocolError("malformed", `${field} がありません`);
  try {
    return fromBase64Url(v);
  } catch {
    throw new ProtocolError("malformed", `${field} の形式が不正です`);
  }
}

function checkEnvelope(env: Envelope, type: MessageType) {
  if (env.v !== PROTOCOL_VERSION) throw new ProtocolError("version_unsupported", "対応していない形式です");
  if (env.type !== type) throw new ProtocolError("malformed", "メッセージ種別が違います");
  if (normalizeId(env.qid, QID_LENGTH) !== env.qid || normalizeId(env.rid, RID_LENGTH) !== env.rid)
    throw new ProtocolError("malformed", "IDの形式が不正です");
}

function parseJson<T>(bytes: Bytes): T {
  try {
    return JSON.parse(utf8.decode(bytes)) as T;
  } catch {
    throw new ProtocolError("malformed", "復号した内容の形式が不正です");
  }
}

// ---------------------------------------------------------------- 回答（回答者 → 設問者）

export interface EncryptAnswerInput {
  qid: string;
  rid: string;
  answer: string;
  questionerEcdhPublicRaw: Bytes;
  answerKeys: CryptoKeyPair;
}

export async function encryptAnswer(i: EncryptAnswerInput): Promise<Envelope> {
  const epkRaw = await exportPublicKey(i.answerKeys.publicKey);
  const recipient = await importEcdhPublicKey(i.questionerEcdhPublicRaw);
  const aad = await buildAad("answer", i.qid, i.rid, epkRaw, i.questionerEcdhPublicRaw);
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = await deriveAesKey(i.answerKeys.privateKey, recipient, salt, aad);
  const body: AnswerPlaintext = { qid: i.qid, answer: i.answer };
  const ct = await seal(key, iv, aad, utf8.encode(JSON.stringify(body)));
  return {
    v: PROTOCOL_VERSION,
    type: "answer",
    qid: i.qid,
    rid: i.rid,
    epk: toBase64Url(epkRaw),
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    ct: toBase64Url(ct),
  };
}

export interface DecryptAnswerResult {
  answer: string;
  /** 返答を暗号化するときに使う回答者の公開鍵 */
  respondentPublicRaw: Bytes;
}

/** 設問者が回答を復号する。expectedQid には自分が開いている問題のQIDを渡す。 */
export async function decryptAnswer(
  env: Envelope,
  expectedQid: string,
  questionKeys: QuestionKeys,
): Promise<DecryptAnswerResult> {
  checkEnvelope(env, "answer");
  const epkRaw = decodeField(env, "epk");
  const sender = await importEcdhPublicKey(epkRaw);
  const myRaw = await exportPublicKey(questionKeys.ecdh.publicKey);
  // AAD には「自分が期待するQID」を使う。別の問題の暗号文が混ざると復号に失敗する。
  const aad = await buildAad("answer", expectedQid, env.rid, epkRaw, myRaw);
  const key = await deriveAesKey(questionKeys.ecdh.privateKey, sender, decodeField(env, "salt"), aad);
  const pt = parseJson<AnswerPlaintext>(await open(key, decodeField(env, "iv"), aad, decodeField(env, "ct")));
  if (pt.qid !== expectedQid || typeof pt.answer !== "string")
    throw new ProtocolError("malformed", "復号した内容の形式が不正です");
  return { answer: pt.answer, respondentPublicRaw: epkRaw };
}

// ---------------------------------------------------------------- 返答（設問者 → 回答者）

export interface EncryptReplyInput {
  qid: string;
  rid: string;
  message: string;
  respondentPublicRaw: Bytes;
  questionKeys: QuestionKeys;
}

export async function encryptReply(i: EncryptReplyInput): Promise<Envelope> {
  const myRaw = await exportPublicKey(i.questionKeys.ecdh.publicKey);
  const recipient = await importEcdhPublicKey(i.respondentPublicRaw);
  const aad = await buildAad("reply", i.qid, i.rid, myRaw, i.respondentPublicRaw);
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = await deriveAesKey(i.questionKeys.ecdh.privateKey, recipient, salt, aad);
  const body: ReplyPlaintext = { message: i.message };
  const ct = await seal(key, iv, aad, utf8.encode(JSON.stringify(body)));
  const sig = new Uint8Array(
    await subtle().sign(ECDSA_SIGN, i.questionKeys.sign.privateKey, replySignedData(aad, salt, iv, ct)),
  );
  return {
    v: PROTOCOL_VERSION,
    type: "reply",
    qid: i.qid,
    rid: i.rid,
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    ct: toBase64Url(ct),
    sig: toBase64Url(sig),
  };
}

export interface DecryptReplyInput {
  expectedQid: string;
  expectedRid: string;
  answerKeys: CryptoKeyPair;
  questionerEcdhPublicRaw: Bytes;
  questionerSignPublicRaw: Bytes;
  /** 回答時に照合したフィンガープリント（区切りなし）。設問者の鍵がすり替わっていないか再確認する。 */
  fingerprint: string;
}

/** 回答者が返答を受け取る。署名を検証してから復号する。 */
export async function decryptReply(env: Envelope, i: DecryptReplyInput): Promise<ReplyPlaintext> {
  checkEnvelope(env, "reply");
  const fp = await fingerprintRaw(i.questionerEcdhPublicRaw, i.questionerSignPublicRaw);
  if (fp !== i.fingerprint) throw new ProtocolError("fingerprint_mismatch", "設問者の鍵が掲示と一致しません");

  const myRaw = await exportPublicKey(i.answerKeys.publicKey);
  const ok = await verifyReplySignature(env, {
    qid: i.expectedQid,
    rid: i.expectedRid,
    questionerEcdhPublicRaw: i.questionerEcdhPublicRaw,
    questionerSignPublicRaw: i.questionerSignPublicRaw,
    respondentPublicRaw: myRaw,
  });
  if (!ok) throw new ProtocolError("signature_invalid", "正規の設問者からの返答ではありません");
  const aad = await buildAad("reply", i.expectedQid, i.expectedRid, i.questionerEcdhPublicRaw, myRaw);
  const salt = decodeField(env, "salt");
  const iv = decodeField(env, "iv");
  const ct = decodeField(env, "ct");

  const sender = await importEcdhPublicKey(i.questionerEcdhPublicRaw);
  const key = await deriveAesKey(i.answerKeys.privateKey, sender, salt, aad);
  const pt = parseJson<ReplyPlaintext>(await open(key, iv, aad, ct));
  if (typeof pt.message !== "string") throw new ProtocolError("malformed", "復号した内容の形式が不正です");
  return pt;
}

export interface VerifyReplyContext {
  qid: string;
  rid: string;
  questionerEcdhPublicRaw: Bytes;
  questionerSignPublicRaw: Bytes;
  respondentPublicRaw: Bytes;
}

/**
 * 返答の署名だけを検証する（復号はしない）。
 * 回答者のほか、サーバーも偽の返答を受け付けないためにこれを使う。
 */
export async function verifyReplySignature(env: Envelope, c: VerifyReplyContext): Promise<boolean> {
  checkEnvelope(env, "reply");
  const aad = await buildAad("reply", c.qid, c.rid, c.questionerEcdhPublicRaw, c.respondentPublicRaw);
  const verifyKey = await importVerifyKey(c.questionerSignPublicRaw);
  const data = replySignedData(aad, decodeField(env, "salt"), decodeField(env, "iv"), decodeField(env, "ct"));
  return subtle().verify(ECDSA_SIGN, verifyKey, decodeField(env, "sig"), data);
}

/** サーバー受信時の形式チェック。暗号文の中身は検証できないので、型・長さ・IDの形式だけを見る。 */
export function validateEnvelopeShape(
  env: unknown,
  type: MessageType,
  limits: { maxCiphertextBytes: number },
): Envelope {
  if (typeof env !== "object" || env === null || Array.isArray(env))
    throw new ProtocolError("malformed", "JSON オブジェクトではありません");
  const e = env as Record<string, unknown>;
  const allowed = type === "answer" ? ["v", "type", "qid", "rid", "epk", "salt", "iv", "ct"] : ["v", "type", "qid", "rid", "salt", "iv", "ct", "sig"];
  for (const k of Object.keys(e)) if (!allowed.includes(k)) throw new ProtocolError("malformed", `不明な項目 ${k}`);
  for (const k of allowed) if (typeof e[k] !== (k === "v" ? "number" : "string")) throw new ProtocolError("malformed", `${k} がありません`);
  const out = e as unknown as Envelope;
  checkEnvelope(out, type);
  const len = (f: "epk" | "salt" | "iv" | "ct" | "sig") => decodeField(out, f).length;
  if (len("salt") !== 32 || len("iv") !== 12) throw new ProtocolError("malformed", "salt または iv の長さが不正です");
  const ct = len("ct");
  if (ct < 16 || ct > limits.maxCiphertextBytes) throw new ProtocolError("malformed", "暗号文の長さが不正です");
  if (type === "answer") assertRawPoint(decodeField(out, "epk"));
  if (type === "reply" && len("sig") !== 64) throw new ProtocolError("malformed", "署名の長さが不正です");
  return out;
}
