import { createServer } from "node:http";
import { loadConfig } from "./config.ts";
import { Store } from "./db.ts";
import { createApp } from "./app.ts";

const config = loadConfig();
const store = new Store(config.dbPath);
const handle = createApp({ config, store });

const swept = store.sweep(Date.now());
if (swept) console.log(`期限切れの問題を ${swept} 件削除しました`);
const timer = setInterval(() => {
  const n = store.sweep(Date.now());
  if (n) console.log(`期限切れの問題を ${n} 件削除しました`);
}, config.sweepIntervalSeconds * 1000);
timer.unref();

const server = createServer(handle);
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.listen(config.port, config.host, () => {
  console.log(`kotaepost server listening on http://${config.host}:${config.port}`);
});

function shutdown() {
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
