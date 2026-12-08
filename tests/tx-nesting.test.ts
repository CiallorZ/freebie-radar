import assert from "node:assert/strict";
import { before, test } from "node:test";

/**
 * P1：`tx` / `txImmediate` 的可重入语义必须是「内层用 SAVEPOINT」。
 *
 * 之前内层只是 `return fn()`：内层抛错时它的写入留在外层事务里，
 * 外层如果 catch 住了这个错继续往下写，提交后就是「内层的半写也被提交」。
 */
process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");

const rows = () =>
  db.all<{ key: string }>("SELECT key FROM settings WHERE key LIKE 'tx-test-%' ORDER BY key").map((r) => r.key);

const write = (key: string) =>
  db.run(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
    key,
    "1",
    new Date().toISOString(),
  );

before(() => {
  db.migrate();
  db.run("DELETE FROM settings WHERE key LIKE 'tx-test-%'");
});

test("内层失败只回滚内层，外层后续写入照常提交（不会把内层半写一起提交）", () => {
  db.run("DELETE FROM settings WHERE key LIKE 'tx-test-%'");
  db.tx(() => {
    write("tx-test-outer-before");
    try {
      db.tx(() => {
        write("tx-test-inner");
        throw new Error("inner boom");
      });
    } catch {
      // 外层自己吞掉内层的错，然后继续写
    }
    write("tx-test-outer-after");
  });

  assert.deepEqual(rows(), ["tx-test-outer-after", "tx-test-outer-before"], "内层写入被 SAVEPOINT 回滚，外层两次写入都在");
});

test("内层失败不被吞掉时整体回滚", () => {
  db.run("DELETE FROM settings WHERE key LIKE 'tx-test-%'");
  assert.throws(() => {
    db.tx(() => {
      write("tx-test-outer-before");
      db.tx(() => {
        write("tx-test-inner");
        throw new Error("inner boom");
      });
    });
  }, /inner boom/);
  assert.deepEqual(rows(), [], "外层与内层的写入全部回滚");
});

test("内层成功后外层再抛错：内层写入同样被回滚（外层统一裁决）", () => {
  db.run("DELETE FROM settings WHERE key LIKE 'tx-test-%'");
  assert.throws(() => {
    db.tx(() => {
      db.tx(() => {
        write("tx-test-inner-ok");
      });
      throw new Error("outer boom");
    });
  }, /outer boom/);
  assert.deepEqual(rows(), [], "内层 already-released 的 savepoint 仍属于外层事务，外层回滚要连带撤销");
});

test("嵌套三层的 savepoint 名不冲突，只回滚最内层", () => {
  db.run("DELETE FROM settings WHERE key LIKE 'tx-test-%'");
  db.tx(() => {
    write("tx-test-l1");
    db.tx(() => {
      write("tx-test-l2");
      try {
        db.tx(() => {
          write("tx-test-l3");
          throw new Error("deep boom");
        });
      } catch {
        write("tx-test-l2-after");
      }
    });
  });
  assert.deepEqual(
    rows(),
    ["tx-test-l1", "tx-test-l2", "tx-test-l2-after"],
    "只有第三层的写入被撤销",
  );
});

test("txImmediate 套 tx（以及反过来）同样按 savepoint 处理", () => {
  db.run("DELETE FROM settings WHERE key LIKE 'tx-test-%'");
  db.txImmediate(() => {
    write("tx-test-imm-outer");
    try {
      db.tx(() => {
        write("tx-test-imm-inner");
        throw new Error("boom");
      });
    } catch {
      write("tx-test-imm-after");
    }
  });
  assert.deepEqual(rows(), ["tx-test-imm-after", "tx-test-imm-outer"]);
});

test("没有事务时的普通写入不受影响（txDepth 归零、没有残留 savepoint）", () => {
  db.run("DELETE FROM settings WHERE key LIKE 'tx-test-%'");
  write("tx-test-plain");
  db.tx(() => write("tx-test-one"));
  assert.deepEqual(rows(), ["tx-test-one", "tx-test-plain"]);
  // 连续跑两轮：如果 savepoint/BEGIN 状态没清理干净，第二次会报 "cannot start a transaction within a transaction"
  db.tx(() => write("tx-test-two"));
  assert.deepEqual(rows(), ["tx-test-one", "tx-test-plain", "tx-test-two"]);
});
