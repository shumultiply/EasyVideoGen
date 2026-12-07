import { Database } from "bun:sqlite";
import { join } from "node:path";
import { renameSync } from "@easyvideogen/file";

// ACT: 全进程共享一个 easyvideogen.db 连接。多个连接打开同一文件会互相锁等，且其中一个在损坏重建
// （改名备份）后，另一个旧连接会继续写被改名的文件，造成数据分裂。
// 调用方每次都要通过 getEasyVideoGenDatabase() 取当前连接，不要缓存到模块级变量：重建后旧引用失效。
let db: Database | undefined;

function databasePath() {
  const directory = process.env.EASYVIDEOGEN_DATA_DIR;
  if (!directory) throw Object.assign(new Error("数据目录尚未初始化"), { status: 500 });
  return join(directory, "easyvideogen.db");
}

function openDatabase(path: string) {
  const database = new Database(path);
  // ACT: WAL 允许读写并发；busy_timeout 让偶发并发写互相等待而不是直接报 SQLITE_BUSY。
  database.run("PRAGMA journal_mode = WAL");
  database.run("PRAGMA busy_timeout = 5000");
  return database;
}

export function getEasyVideoGenDatabase() {
  return (db ??= openDatabase(databasePath()));
}

// ACT: 数据库文件损坏时改名备份后重建连接，避免依赖接口永久 500；先关闭旧连接再改名，
// 旧文件留作人工排查，历史记录随之清空（媒体任务幂等可重放，全局库可重建）。
export function rebuildEasyVideoGenDatabase() {
  const path = databasePath();
  db?.close();
  db = undefined;
  renameSync(path, `${path}.corrupt-${Date.now()}`);
  return (db = openDatabase(path));
}
