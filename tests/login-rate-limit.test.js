import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { recordLoginFailure } from "../src/security.js";

function d1Adapter(database) {
  return {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async run() {
              const result = database.prepare(sql).run(...values);
              return { meta: { changes: Number(result.changes) } };
            },
            async first() {
              return database.prepare(sql).get(...values) || null;
            },
          };
        },
      };
    },
  };
}

test("并发登录失败通过原子递增正确累计并触发锁定", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    "CREATE TABLE login_attempts (" +
    "ip_hash TEXT PRIMARY KEY, attempts INTEGER NOT NULL, " +
    "window_started_at INTEGER NOT NULL, locked_until INTEGER)",
  );
  const db = d1Adapter(sqlite);

  await Promise.all(Array.from({ length: 20 }, () =>
    recordLoginFailure(db, "hashed-ip", 1000, 900, 5, 900)
  ));

  const row = sqlite.prepare("SELECT attempts, window_started_at, locked_until FROM login_attempts WHERE ip_hash = ?")
    .get("hashed-ip");
  assert.equal(row.attempts, 20);
  assert.equal(row.window_started_at, 1000);
  assert.equal(row.locked_until, 1900);

  const reset = await recordLoginFailure(db, "hashed-ip", 2000, 900, 5, 900);
  assert.equal(reset.attempts, 1);
  assert.equal(reset.window_started_at, 2000);
  assert.equal(reset.locked_until, null);
  sqlite.close();
});
