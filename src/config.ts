/**
 * 配置：三档 profile + 环境变量。
 *
 * 设计要点：**profile 决定能否产出正式评测报表**。
 * `dev` 允许指向任意端点用于高频迭代；`baseline` 必须是自有 key 的官方端点，
 * 因为公布的数字必须能被第三方用同一 model 版本重跑出来。
 *
 * 这条规则写进代码（eval 命令会检查），而不是写在文档里靠自觉。
 */

export type ProfileName = "dev" | "baseline" | "local";

export interface AgentConfig {
  profile: ProfileName;
  baseUrl: string;
  model: string;
  apiKey: string;
  maxSteps: number;
  /** 上下文窗口上限（token），未配置表示不裁剪 */
  contextLimit?: number;
  /** 为响应预留 token */
  reserveForResponse?: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const PROFILES: readonly ProfileName[] = ["dev", "baseline", "local"];

/** 从环境变量读取配置。缺失必填项时报出具体变量名 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AgentConfig {
  const rawProfile = env.AGENT_PROFILE ?? "dev";
  if (!PROFILES.includes(rawProfile as ProfileName)) {
    throw new ConfigError(
      `AGENT_PROFILE="${rawProfile}" 无效，可选：${PROFILES.join(" / ")}`,
    );
  }
  const profile = rawProfile as ProfileName;

  const baseUrl = requireEnv(env, "AGENT_BASE_URL");
  const model = requireEnv(env, "AGENT_MODEL");

  // local profile 不要求真实 key（Ollama 等本地服务通常不校验）
  const apiKey = profile === "local" ? (env.AGENT_API_KEY ?? "local") : requireEnv(env, "AGENT_API_KEY");

  const maxSteps = parsePositiveInt(env.AGENT_MAX_STEPS, 8, "AGENT_MAX_STEPS");
  const contextLimit = parseOptionalPositiveInt(env.AGENT_CONTEXT_LIMIT, "AGENT_CONTEXT_LIMIT");
  const reserveForResponse = parseOptionalPositiveInt(
    env.AGENT_RESERVE_TOKENS,
    "AGENT_RESERVE_TOKENS",
  );

  const config: AgentConfig = { profile, baseUrl, model, apiKey, maxSteps };
  if (contextLimit !== undefined) config.contextLimit = contextLimit;
  if (reserveForResponse !== undefined) config.reserveForResponse = reserveForResponse;
  return config;
}

/** 只有 baseline 允许产出正式报表 */
export function canProduceBaselineReport(config: AgentConfig): boolean {
  return config.profile === "baseline";
}

function requireEnv(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(`缺少环境变量 ${key}（参考 .env.example）`);
  }
  return value;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  key: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ConfigError(`${key}="${raw}" 必须是正整数`);
  }
  return n;
}

function parseOptionalPositiveInt(
  raw: string | undefined,
  key: string,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return parsePositiveInt(raw, 0, key);
}
