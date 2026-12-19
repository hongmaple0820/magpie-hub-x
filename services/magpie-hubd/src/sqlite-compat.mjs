// 双运行时 SQLite 适配层：Node.js >= 22 走内置 node:sqlite (DatabaseSync)，Bun 单文件编译态走内置 bun:sqlite (Database)。
import { createRequire } from "node:module";

const req = createRequire(import.meta.url);
let SqliteCtor = null;

function resolveSqliteCtor() {
  if (SqliteCtor) return SqliteCtor;
  if (typeof globalThis.Bun !== "undefined") {
    const mod = req("bun:sqlite");
    SqliteCtor = mod.Database;
    return SqliteCtor;
  }
  const nodeModId = "node:" + "sqlite";
  const mod = req(nodeModId);
  SqliteCtor = mod.DatabaseSync;
  return SqliteCtor;
}

export function openSqlite(dbPath) {
  const Ctor = resolveSqliteCtor();
  return new Ctor(dbPath);
}
