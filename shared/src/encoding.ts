// バイト列と文字列の変換。外部ライブラリを使わずに実装する。

/** ArrayBuffer を背後に持つバイト列（Web Crypto API に渡せる型） */
export type Bytes = Uint8Array<ArrayBuffer>;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Crockford Base32（I, L, O, U を使わない表記）。ビット列を先頭から5bitずつ読む。 */
export function crockfordEncode(bytes: Bytes, bits = bytes.length * 8): string {
  if (bits > bytes.length * 8) throw new RangeError("bits exceeds input length");
  let out = "";
  for (let pos = 0; pos < bits; pos += 5) {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const bit = pos + i;
      const b = bit < bits ? ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1) : 0;
      v = (v << 1) | b;
    }
    out += CROCKFORD[v];
  }
  return out;
}

/** 手入力された Crockford Base32 を正規化する（小文字、区切り、紛らわしい文字を吸収）。 */
export function normalizeCrockford(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s\-_]/g, "")
    .replace(/[O]/g, "0")
    .replace(/[IL]/g, "1");
}

export function isCrockford(s: string): boolean {
  return /^[0-9A-HJKMNP-TV-Z]+$/.test(s);
}

/** n文字ごとにハイフンで区切る。 */
export function group(s: string, n: number): string {
  return s.match(new RegExp(`.{1,${n}}`, "g"))?.join("-") ?? "";
}

export function toBase64Url(bytes: Bytes): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(s: string): Bytes {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("invalid base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const utf8 = {
  encode: (s: string) => new TextEncoder().encode(s),
  decode: (b: Bytes) => new TextDecoder("utf-8", { fatal: true }).decode(b),
};

export function concatBytes(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** 各要素を「4バイトのビッグエンディアン長 + 中身」で連結する。区切り文字の曖昧さをなくすための正規化。 */
export function lengthPrefixed(parts: (Bytes | string)[]): Bytes {
  const chunks: Bytes[] = [];
  for (const p of parts) {
    const bytes = typeof p === "string" ? utf8.encode(p) : p;
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, bytes.length, false);
    chunks.push(len, bytes);
  }
  return concatBytes(...chunks);
}

export function randomBytes(n: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function bytesEqual(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}
