/**
 * local-fs.ts 测试。
 *
 * 安全相关的测试比功能测试更重要：路径越界是这类工具最常见的事故来源。
 * 重点验证 `../` 与符号链接不能被字符串前缀比较绕过。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalFs, ReadOnlyFs, isInside } from "../../src/tools/local-fs.ts";
import { FileTooLargeError, PathNotAllowedError } from "../../src/tools/fs-seam.ts";

interface Fixture {
  root: string;
  cleanup: () => Promise<void>;
}

async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "agent-lib-fs-"));
  await writeFile(join(root, "a.ts"), "export const a = 1;\n", "utf8");
  await writeFile(join(root, "b.md"), "# 标题\n\n正文提到 TODO\n", "utf8");
  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(root, "sub", "c.ts"), "const c = 2;\n", "utf8");
  await mkdir(join(root, "node_modules"), { recursive: true });
  await writeFile(join(root, "node_modules", "skip.ts"), "SHOULD_NOT_MATCH\n", "utf8");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("read：读出文件内容", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    assert.match(await fs.read(join(f.root, "a.ts")), /export const a = 1/);
  } finally {
    await f.cleanup();
  }
});

test("list：目录在前，同类按名字排序", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    const entries = await fs.list(f.root);
    const dirs = entries.filter((e) => e.kind === "dir").map((e) => e.name);
    const files = entries.filter((e) => e.kind === "file").map((e) => e.name);

    assert.deepEqual(dirs, [...dirs].sort(), "目录应按名排序");
    assert.deepEqual(files, [...files].sort(), "文件应按名排序");
    // 第一个必须是目录
    assert.equal(entries[0]!.kind, "dir");
  } finally {
    await f.cleanup();
  }
});

test("list：文件带大小", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    const entries = await fs.list(f.root);
    const a = entries.find((e) => e.name === "a.ts")!;
    assert.equal(typeof a.size, "number");
    assert.ok(a.size! > 0);
  } finally {
    await f.cleanup();
  }
});

test("search：递归搜索并给出行号", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    const matches = await fs.search("TODO", f.root);
    assert.equal(matches.length, 1);
    assert.match(matches[0]!.path, /b\.md$/);
    assert.equal(matches[0]!.line, 3);
  } finally {
    await f.cleanup();
  }
});

test("search：跳过 node_modules", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    const matches = await fs.search("SHOULD_NOT_MATCH", f.root);
    assert.equal(matches.length, 0, "噪音目录必须跳过");
  } finally {
    await f.cleanup();
  }
});

test("search：单文件也支持", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    const matches = await fs.search("const", join(f.root, "a.ts"));
    assert.equal(matches.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("search：结果数有上限", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root], maxMatches: 1 });
    const matches = await fs.search(".", f.root);
    assert.equal(matches.length, 1);
  } finally {
    await f.cleanup();
  }
});

/* ---------------- 安全：路径越界 ---------------- */

test("只读根目录之外的路径被拒绝", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    await assert.rejects(
      () => fs.read(resolve(f.root, "..", "outside.txt")),
      (err: unknown) => err instanceof PathNotAllowedError || (err as NodeJS.ErrnoException).code === "ENOENT",
    );
  } finally {
    await f.cleanup();
  }
});

test("../ 不能绕过根目录限制", async () => {
  const f = await makeFixture();
  const outside = resolve(f.root, "..", "secret.txt");
  await writeFile(outside, "SECRET", "utf8");
  try {
    const fs = new LocalFs({ roots: [f.root] });
    await assert.rejects(
      () => fs.read(join(f.root, "..", "secret.txt")),
      (err: unknown) => err instanceof PathNotAllowedError,
      "../ 必须被 realpath 解掉后比对",
    );
  } finally {
    await rm(outside, { force: true });
    await f.cleanup();
  }
});

test("符号链接指向外部时被拒绝", async () => {
  const f = await makeFixture();
  const outside = await mkdtemp(join(tmpdir(), "agent-lib-outside-"));
  await writeFile(join(outside, "secret.txt"), "SECRET", "utf8");

  try {
    // Windows 上创建符号链接需要权限，失败则跳过
    try {
      await symlink(join(outside, "secret.txt"), join(f.root, "link.txt"));
    } catch {
      return; // 无权限，跳过此用例
    }

    const fs = new LocalFs({ roots: [f.root] });
    await assert.rejects(
      () => fs.read(join(f.root, "link.txt")),
      (err: unknown) => err instanceof PathNotAllowedError,
      "符号链接必须被 realpath 解析后再判断",
    );
  } finally {
    await rm(outside, { recursive: true, force: true });
    await f.cleanup();
  }
});

test("isInside：前缀相似不算在内", () => {
  assert.equal(isInside("/a/b", "/a/b"), true);
  assert.equal(isInside("/a/b/c", "/a/b"), true);
  assert.equal(isInside("/a/bc", "/a/b"), false, "/a/bc 不是 /a/b 的子路径");
});

test("不传 roots 时不限制路径", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs();
    assert.match(await fs.read(join(f.root, "a.ts")), /export const a/);
  } finally {
    await f.cleanup();
  }
});

/* ---------------- 体积上限 ---------------- */

test("超过体积上限时抛错，而不是静默截断", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root], maxFileSize: 5 });
    await assert.rejects(
      () => fs.read(join(f.root, "a.ts")),
      (err: unknown) => {
        assert.ok(err instanceof FileTooLargeError);
        assert.ok(err.size > 5);
        assert.equal(err.limit, 5);
        return true;
      },
      "静默截断会让模型以为读到了完整文件",
    );
  } finally {
    await f.cleanup();
  }
});

test("搜索跳过超大文件但不报错", async () => {
  const f = await makeFixture();
  try {
    await writeFile(join(f.root, "big.txt"), "NEEDLE " + "x".repeat(1000), "utf8");
    const fs = new LocalFs({ roots: [f.root], maxFileSize: 100 });
    const matches = await fs.search("NEEDLE", f.root);
    // 大文件被跳过，但整体搜索仍然成功
    assert.equal(matches.length, 0);
  } finally {
    await f.cleanup();
  }
});

/* ---------------- 其它 ---------------- */

test("exists：存在返回 true，不存在返回 false", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    assert.equal(await fs.exists(join(f.root, "a.ts")), true);
    assert.equal(await fs.exists(join(f.root, "nope.ts")), false);
  } finally {
    await f.cleanup();
  }
});

test("读目录时报错而不是返回垃圾", async () => {
  const f = await makeFixture();
  try {
    const fs = new LocalFs({ roots: [f.root] });
    await assert.rejects(() => fs.read(f.root), /不是文件/);
  } finally {
    await f.cleanup();
  }
});

test("ReadOnlyFs 转发全部读方法", async () => {
  const f = await makeFixture();
  try {
    const fs = new ReadOnlyFs(new LocalFs({ roots: [f.root] }));
    assert.match(await fs.read(join(f.root, "a.ts")), /export/);
    assert.ok((await fs.list(f.root)).length > 0);
    assert.equal((await fs.search("export", f.root)).length, 1);
    assert.equal(await fs.exists(join(f.root, "a.ts")), true);
  } finally {
    await f.cleanup();
  }
});
