/**
 * 配置：三档 profile + 端点预设。
 *
 * 核心分工（这是本项目的取舍，不是随手定的）：
 *
 * - `dev`：本地高频迭代。允许指向**免密车道**（上游公开额度，无需 key），
 *   省钱且不用申请。但它跑的 token 与失败**不计入基线**。
 * - `baseline`：出正式报表。**必须自有 key 的官方端点**，
 *   且禁止指向免密车道（见 assertBaselineIsReal）。
 * - `local`：Ollama / llama.cpp，离线与 CI 用。
 *
 * 为什么要有 assertBaselineIsReal 这道闸：免密车道的模型名单与额度
 * 由上游随时变更，用它跑出来的数字不可复现。公布出去就是误导。
 * 这条规则写进代码，而不是写在文档里靠自觉。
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
  /** 使用的预设名，未用预设时为 undefined */
  preset?: string;
  /** 该端点是否为免密车道（无需真实 key） */
  keyless: boolean;
  /** 请求重试次数（含首次），默认 3 */
  maxAttempts: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const PROFILES: readonly ProfileName[] = ["dev", "baseline", "local"];

/**
 * 端点预设。
 *
 * 只提供 baseUrl 与鉴权方式，**不预设模型名**——免密车道的模型清单由上游
 * 随时增删（实测 README 里就有模型因上游下线而被移除），硬编码一个
 * 迟早失效的名字只会让人以为配置错了。模型必须显式给。
 */
export interface EndpointPreset {
  baseUrl: string;
  /** 免密车道用字面量 key，真实端点留空由环境变量提供 */
  apiKey?: string;
  keyless: boolean;
  /** 给人看的说明 */
  note: string;
}

export const PRESETS: Readonly<Record<string, EndpointPreset>> = {
  /** OpenCode 的免密网关：公开额度，Authorization 就是字面量 public */
  "opencode-free": {
    baseUrl: "https://opencode.ai/inference/v1",
    apiKey: "public",
    keyless: true,
    note: "OpenCode Zen 免密车道。注意：实测按 x-opencode-* 客户端指纹限流，非官方客户端会返回 429 FreeUsageLimitError。优先用 kilo-free。",
  },
  /** Kilo AI 公共网关：isFree 的模型不需要任何凭据 */
  "kilo-free": {
    baseUrl: "https://api.kilo.ai/api/gateway",
    apiKey: "",
    keyless: true,
    note: "Kilo AI 公共网关免费池。模型名用 kilo-auto/free（自动路由到免费模型），或用 list-free-models 脚本查当前清单。",
  },
  /** 智谱：有长期免费的 Flash 档，但仍需注册 key */
  zhipu: {
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    keyless: false,
    note: "智谱。GLM-4.7-Flash 等型号长期标价免费，但仍需注册获取 key。",
  },
  deepseek: {
    baseUrl: "https://api.deepseek.com",
    keyless: false,
    note: "DeepSeek 官方。按量计费，新账号可能有赠送余额。",
  },
  siliconflow: {
    baseUrl: "https://api.siliconflow.cn/v1",
    keyless: false,
    note: "硅基流动。部分小模型长期免费，大模型按量计费。",
  },
  ollama: {
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "ollama",
    keyless: true,
    note: "本地 Ollama。无需 key，适合离线与 CI。",
  },
};

/** 已知的免密车道主机名。用于防止 baseline 误用 */
const KEYLESS_HOSTS: readonly string[] = [
  "opencode.ai",
  "api.kilo.ai",
  "127.0.0.1",
  "localhost",
];

/**
 * 从环境变量读取配置。
 *
 * 不自动读 .env —— 那是调用方（CLI / eval / chat）的责任，
 * 这样 loadConfig 保持纯函数、可测。调用方应先 applyEnvFile()。
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AgentConfig {
  const profile = parseProfile(env.AGENT_PROFILE);
  const presetName = trimOrUndefined(env.AGENT_PRESET);
  const preset = presetName ? lookupPreset(presetName) : undefined;

  // baseUrl 优先取显式配置，其次取预设
  const baseUrl = trimOrUndefined(env.AGENT_BASE_URL) ?? preset?.baseUrl;
  if (!baseUrl) {
    throw new ConfigError(
      presetName
        ? `预设 "${presetName}" 没有提供 baseUrl，请显式设置 AGENT_BASE_URL`
        : "缺少 AGENT_BASE_URL，或设置 AGENT_PRESET 使用预设（可用：" +
          `${Object.keys(PRESETS).join(" / ")}）`,
    );
  }

  // 免密车道不需要真实 key；其余来源按 profile 决定是否强制
  const keyless = preset?.keyless ?? isKeylessHost(baseUrl);
  const envKey = trimOrUndefined(env.AGENT_API_KEY);
  const apiKey = envKey ?? preset?.apiKey ?? (profile === "local" ? "local" : undefined);

  if (apiKey === undefined || (apiKey === "" && !keyless)) {
    if (!keyless) {
      throw new ConfigError(
        `缺少 AGENT_API_KEY。profile=${profile} 需要真实 key` +
          (preset ? `（预设 "${presetName}"）` : "") +
          "。免密车道请用 AGENT_PRESET=opencode-free / kilo-free。",
      );
    }
  }

  const model = requireEnv(env, "AGENT_MODEL");
  const maxSteps = parsePositiveInt(env.AGENT_MAX_STEPS, 8, "AGENT_MAX_STEPS");
  const maxAttempts = parsePositiveInt(env.AGENT_MAX_ATTEMPTS, 3, "AGENT_MAX_ATTEMPTS");
  const contextLimit = parseOptionalPositiveInt(env.AGENT_CONTEXT_LIMIT, "AGENT_CONTEXT_LIMIT");
  const reserveForResponse = parseOptionalPositiveInt(
    env.AGENT_RESERVE_TOKENS,
    "AGENT_RESERVE_TOKENS",
  );

  const config: AgentConfig = {
    profile,
    baseUrl,
    model,
    apiKey: apiKey ?? "",
    maxSteps,
    keyless,
    maxAttempts,
  };
  if (contextLimit !== undefined) config.contextLimit = contextLimit;
  if (reserveForResponse !== undefined) config.reserveForResponse = reserveForResponse;
  if (presetName !== undefined) config.preset = presetName;

  // 最后一道闸：baseline 不允许落在免密车道
  assertBaselineIsReal(config, env);

  return config;
}

/**
 * baseline 必须指向自有 key 的真实端点。
 *
 * 单独导出便于测试与 CLI 提前校验。错误消息要给可操作的下一步，
 * 而不是只说「不允许」。
 *
 * 逃生门：AGENT_ALLOW_TEST_ENDPOINT=1 时跳过主机检查。仅用于测试脚本
 * 对本地假上游跑完整流程——真实使用中打开它会让报表失去意义，
 * 所以变量名本身就在提醒这一点。
 */
export function assertBaselineIsReal(
  config: AgentConfig,
  env: Record<string, string | undefined> = process.env,
): void {
  if (config.profile !== "baseline") return;

  const allowTest =
    env.AGENT_ALLOW_TEST_ENDPOINT === "1" || env.AGENT_ALLOW_TEST_ENDPOINT === "true";

  if (config.keyless && !allowTest) {
    throw new ConfigError(
      `baseline 不能使用免密端点（${config.baseUrl}）。\n` +
        "理由：免密车道的模型名单与额度由上游随时变更，跑出的数字不可复现，不能作为基线公布。\n" +
        "做法：把 AGENT_PROFILE 改成 dev 用于本地迭代；要出正式报表时，\n" +
        "      设 AGENT_PRESET=deepseek（或 zhipu / siliconflow）并配置自己的 AGENT_API_KEY。",
    );
  }

  const key = config.apiKey.trim();
  if (key === "" || PLACEHOLDER_KEYS.has(key)) {
    throw new ConfigError(
      `baseline 需要真实的 AGENT_API_KEY，当前值${key === "" ? "为空" : `是占位符 "${key}"`}。`,
    );
  }
}

/** 明显是占位符的 key，避免有人填了 xxx 就以为配好了 */
const PLACEHOLDER_KEYS: ReadonlySet<string> = new Set([
  "xxx",
  "your-key",
  "your_api_key",
  "changeme",
  "test",
  "sk-xxx",
]);

/** 只有 baseline 允许产出正式报表 */
export function canProduceBaselineReport(config: AgentConfig): boolean {
  return config.profile === "baseline";
}

/** 描述当前配置，供 CLI 启动时打印 */
export function describeConfig(config: AgentConfig): string {
  const lines = [
    `profile : ${config.profile}`,
    `endpoint: ${config.baseUrl}${config.keyless ? "  （免密车道）" : ""}`,
    `model   : ${config.model}`,
    `重试    : 最多 ${config.maxAttempts} 次尝试`,
  ];
  if (config.preset) {
    const note = PRESETS[config.preset]?.note;
    lines.push(`preset  : ${config.preset}${note ? ` — ${note}` : ""}`);
  }
  if (config.profile !== "baseline" && !config.keyless) {
    lines.push("提示    : 当前不是 baseline，评测不会生成正式报表");
  }
  return lines.join("\n");
}

function parseProfile(raw: string | undefined): ProfileName {
  const value = trimOrUndefined(raw) ?? "dev";
  if (!PROFILES.includes(value as ProfileName)) {
    throw new ConfigError(`AGENT_PROFILE="${value}" 无效，可选：${PROFILES.join(" / ")}`);
  }
  return value as ProfileName;
}

function lookupPreset(name: string): EndpointPreset {
  const preset = PRESETS[name];
  if (!preset) {
    throw new ConfigError(
      `未知预设 "${name}"。可用：${Object.keys(PRESETS).join(" / ")}`,
    );
  }
  return preset;
}

/** 判断端点是否属于免密车道（没有显式预设时的兜底） */
export function isKeylessHost(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    return KEYLESS_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

function requireEnv(env: Record<string, string | undefined>, key: string): string {
  const value = trimOrUndefined(env[key]);
  if (value === undefined) {
    const hint =
      key === "AGENT_MODEL"
        ? "。免密车道的模型名由上游决定且随时变化，请到对应网关的 /models 查当前可用名。"
        : "（参考 .env.example）";
    throw new ConfigError(`缺少环境变量 ${key}${hint}`);
  }
  return value;
}

function trimOrUndefined(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  return t === "" ? undefined : t;
}

function parsePositiveInt(raw: string | undefined, fallback: number, key: string): number {
  const value = trimOrUndefined(raw);
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ConfigError(`${key}="${value}" 必须是正整数`);
  }
  return n;
}

function parseOptionalPositiveInt(raw: string | undefined, key: string): number | undefined {
  const value = trimOrUndefined(raw);
  if (value === undefined) return undefined;
  return parsePositiveInt(value, 0, key);
}
