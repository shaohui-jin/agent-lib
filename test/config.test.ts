/**
 * config.ts 测试。
 *
 * 重点不是「能读环境变量」，而是**三档 profile 的分工真的被强制**：
 * baseline 落在免密车道必须被拒绝，而不是靠文档提醒。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ConfigError,
  PRESETS,
  assertBaselineIsReal,
  canProduceBaselineReport,
  describeConfig,
  isKeylessHost,
  loadConfig,
} from "../src/config.ts";

const base = {
  AGENT_MODEL: "some-model",
};

test("最小配置：dev + 显式 baseUrl + key", () => {
  const c = loadConfig({
    ...base,
    AGENT_PROFILE: "dev",
    AGENT_BASE_URL: "https://api.example.com/v1",
    AGENT_API_KEY: "sk-real-key",
  });

  assert.equal(c.profile, "dev");
  assert.equal(c.baseUrl, "https://api.example.com/v1");
  assert.equal(c.model, "some-model");
  assert.equal(c.keyless, false);
  assert.equal(c.maxSteps, 8);
});

test("未设 profile 时默认 dev", () => {
  const c = loadConfig({
    ...base,
    AGENT_BASE_URL: "https://api.example.com/v1",
    AGENT_API_KEY: "k",
  });
  assert.equal(c.profile, "dev");
});

test("未知 profile 报错并列出可选值", () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        AGENT_PROFILE: "production",
        AGENT_BASE_URL: "https://x/v1",
        AGENT_API_KEY: "k",
      }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /dev \/ baseline \/ local/);
      return true;
    },
  );
});

test("缺 baseUrl 且无预设时报错并提示可用预设", () => {
  assert.throws(
    () => loadConfig({ ...base, AGENT_API_KEY: "k" }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /AGENT_PRESET/);
      assert.match(err.message, /opencode-free/);
      return true;
    },
  );
});

test("缺 model 时提示去 /models 查", () => {
  assert.throws(
    () =>
      loadConfig({
        AGENT_PRESET: "opencode-free",
      }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /AGENT_MODEL/);
      assert.match(err.message, /models/, "免密车道该提示去查模型列表");
      return true;
    },
  );
});

/* ---------------- 预设 ---------------- */

test("预设提供 baseUrl 与免密标记", () => {
  const c = loadConfig({ ...base, AGENT_PROFILE: "dev", AGENT_PRESET: "opencode-free" });

  assert.equal(c.baseUrl, PRESETS["opencode-free"]!.baseUrl);
  assert.equal(c.keyless, true);
  assert.equal(c.preset, "opencode-free");
  assert.equal(c.apiKey, "public", "免密车道的 key 是字面量 public");
});

test("kilo-free 预设不需要任何 key", () => {
  const c = loadConfig({ ...base, AGENT_PROFILE: "dev", AGENT_PRESET: "kilo-free" });
  assert.equal(c.keyless, true);
});

test("显式 baseUrl 覆盖预设", () => {
  const c = loadConfig({
    ...base,
    AGENT_PROFILE: "dev",
    AGENT_PRESET: "opencode-free",
    AGENT_BASE_URL: "https://api.example.com/v1",
    AGENT_API_KEY: "k",
  });
  assert.equal(c.baseUrl, "https://api.example.com/v1");
});

test("未知预设报错并列出可用项", () => {
  assert.throws(
    () => loadConfig({ ...base, AGENT_PRESET: "not-a-preset" }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /未知预设/);
      assert.match(err.message, /deepseek/);
      return true;
    },
  );
});

test("真实端点预设仍要求 key", () => {
  assert.throws(
    () => loadConfig({ ...base, AGENT_PROFILE: "baseline", AGENT_PRESET: "deepseek" }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /AGENT_API_KEY/);
      return true;
    },
  );
});

test("ollama 预设无需 key", () => {
  const c = loadConfig({ ...base, AGENT_PROFILE: "local", AGENT_PRESET: "ollama" });
  assert.equal(c.keyless, true);
  assert.equal(c.baseUrl, "http://127.0.0.1:11434/v1");
});

/* ---------------- 核心闸门：baseline 不能用免密端点 ---------------- */

test("baseline 用免密预设被拒绝，且给出可操作方案", () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        AGENT_PROFILE: "baseline",
        AGENT_PRESET: "opencode-free",
      }),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, /baseline 不能使用免密端点/);
      // 必须告诉人怎么改，而不是只说不允许
      assert.match(err.message, /AGENT_PROFILE 改成 dev/);
      assert.match(err.message, /deepseek/);
      return true;
    },
  );
});

test("baseline 用免费主机名的显式 URL 也被拒绝", () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        AGENT_PROFILE: "baseline",
        AGENT_BASE_URL: "https://opencode.ai/inference/v1",
        AGENT_API_KEY: "public",
      }),
    (err: unknown) => {
      assert.match((err as Error).message, /免密端点/);
      return true;
    },
  );
});

test("baseline 用 localhost 被拒绝（本地跑不出可复现数字）", () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        AGENT_PROFILE: "baseline",
        AGENT_BASE_URL: "http://127.0.0.1:11434/v1",
        AGENT_API_KEY: "x",
      }),
    (err: unknown) => {
      assert.match((err as Error).message, /免密端点/);
      return true;
    },
  );
});

test("baseline 用真实端点 + 真实 key 通过", () => {
  const c = loadConfig({
    ...base,
    AGENT_PROFILE: "baseline",
    AGENT_PRESET: "deepseek",
    AGENT_API_KEY: "sk-abcdef123456",
  });
  assert.equal(c.profile, "baseline");
  assert.equal(c.keyless, false);
  assert.equal(canProduceBaselineReport(c), true);
});

test("baseline 用占位符 key 被拒绝", () => {
  for (const placeholder of ["xxx", "your-key", "test", "sk-xxx"]) {
    assert.throws(
      () =>
        loadConfig({
          ...base,
          AGENT_PROFILE: "baseline",
          AGENT_PRESET: "deepseek",
          AGENT_API_KEY: placeholder,
        }),
      (err: unknown) => {
        assert.match((err as Error).message, /占位符|真实/);
        return true;
      },
      `占位符 "${placeholder}" 应被拒绝`,
    );
  }
});

test("dev 也可以用真实端点（本地迭代不禁止）", () => {
  const c = loadConfig({
    ...base,
    AGENT_PROFILE: "dev",
    AGENT_PRESET: "deepseek",
    AGENT_API_KEY: "sk-real",
  });
  assert.equal(c.profile, "dev");
  assert.equal(canProduceBaselineReport(c), false);
});

test("assertBaselineIsReal 对非 baseline 不做任何事", () => {
  // 不抛即通过
  assertBaselineIsReal({
    profile: "dev",
    baseUrl: "https://opencode.ai/inference/v1",
    model: "m",
    apiKey: "public",
    maxSteps: 8,
    keyless: true,
    maxAttempts: 3,
  });
});

test("逃生门只对测试端点放行，且必须显式打开", () => {
  const keyless = {
    profile: "baseline" as const,
    baseUrl: "http://127.0.0.1:9999/v1",
    model: "m",
    apiKey: "k",
    maxSteps: 8,
    keyless: true,
    maxAttempts: 3,
  };

  // 默认拒绝
  assert.throws(() => assertBaselineIsReal(keyless, {}), /免密端点/);

  // 显式打开才放行
  assert.doesNotThrow(() => assertBaselineIsReal(keyless, { AGENT_ALLOW_TEST_ENDPOINT: "1" }));
  assert.doesNotThrow(() => assertBaselineIsReal(keyless, { AGENT_ALLOW_TEST_ENDPOINT: "true" }));

  // 其他值不生效
  assert.throws(() => assertBaselineIsReal(keyless, { AGENT_ALLOW_TEST_ENDPOINT: "0" }), /免密端点/);
});

/* ---------------- 免密主机识别 ---------------- */

test("isKeylessHost 识别已知免费主机", () => {
  assert.equal(isKeylessHost("https://opencode.ai/inference/v1"), true);
  assert.equal(isKeylessHost("https://api.kilo.ai/api/gateway"), true);
  assert.equal(isKeylessHost("http://127.0.0.1:11434/v1"), true);
  assert.equal(isKeylessHost("http://localhost:8080"), true);
});

test("isKeylessHost 不误判真实厂商", () => {
  assert.equal(isKeylessHost("https://api.deepseek.com"), false);
  assert.equal(isKeylessHost("https://open.bigmodel.cn/api/paas/v4"), false);
  assert.equal(isKeylessHost("https://api.siliconflow.cn/v1"), false);
});

test("isKeylessHost 对子域也生效", () => {
  assert.equal(isKeylessHost("https://foo.opencode.ai/v1"), true);
});

test("isKeylessHost 对非法 URL 返回 false 而不抛错", () => {
  assert.equal(isKeylessHost("not a url"), false);
});

/* ---------------- 其它 ---------------- */

test("local profile 不要求 key", () => {
  const c = loadConfig({
    ...base,
    AGENT_PROFILE: "local",
    AGENT_BASE_URL: "http://127.0.0.1:11434/v1",
  });
  assert.equal(c.apiKey, "local");
});

test("maxSteps 必须是正整数", () => {
  assert.throws(
    () =>
      loadConfig({
        ...base,
        AGENT_BASE_URL: "https://x/v1",
        AGENT_API_KEY: "k",
        AGENT_MAX_STEPS: "0",
      }),
    /必须是正整数/,
  );
});

test("contextLimit 与 reserve 被解析", () => {
  const c = loadConfig({
    ...base,
    AGENT_BASE_URL: "https://x/v1",
    AGENT_API_KEY: "k",
    AGENT_CONTEXT_LIMIT: "128000",
    AGENT_RESERVE_TOKENS: "4096",
  });
  assert.equal(c.contextLimit, 128000);
  assert.equal(c.reserveForResponse, 4096);
});

test("空字符串视同未设置", () => {
  const c = loadConfig({
    ...base,
    AGENT_BASE_URL: "https://x/v1",
    AGENT_API_KEY: "k",
    AGENT_MAX_STEPS: "  ",
    AGENT_CONTEXT_LIMIT: "",
  });
  assert.equal(c.maxSteps, 8);
  assert.equal(c.contextLimit, undefined);
});

test("describeConfig 标明免密车道和非 baseline", () => {
  const keyless = loadConfig({ ...base, AGENT_PROFILE: "dev", AGENT_PRESET: "kilo-free" });
  const text = describeConfig(keyless);
  assert.match(text, /免密车道/);
  assert.doesNotMatch(text, /不会生成正式报表/);

  const real = loadConfig({
    ...base,
    AGENT_PROFILE: "dev",
    AGENT_PRESET: "deepseek",
    AGENT_API_KEY: "sk-real",
  });
  assert.match(describeConfig(real), /不会生成正式报表/);
});
