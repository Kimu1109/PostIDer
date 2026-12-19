import { KeyStore } from "@kotaepost/shared";

let opened: Promise<KeyStore> | undefined;

/** アプリ全体で1つの IndexedDB 接続を使う */
export function keystore(): Promise<KeyStore> {
  opened ??= KeyStore.open().catch((e) => {
    opened = undefined;
    throw e;
  });
  return opened;
}
