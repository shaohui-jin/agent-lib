/**
 * 启动引导：加载 .env 后读配置。
 *
 * 单独抽一个文件是因为 CLI / eval / chat 三个入口都要这套流程，
 * 而「配置从哪来」出错时最难排查——集中在一处才能给出统一、准确的提示。
 */

import { resolve } from "node:path";
import { applyEnvFile, loadEnvFile } from "./env-file.ts";
import { ConfigError, PRESETS, describeConfig, loadConfig, type AgentConfig } from "./config.ts";

export interface BootstrapResult {
  config: AgentConfig;
  /** .env 是否被找到 */
  envFound: boolean;
  /** .env 相对进程环境新提供的键 */
  envApplied: string[];
  /** 被真实环境变量覆盖掉的键（.env 里有但没生效） */
  envSkipped: string[];
  /** 解析 .env 时的警告（格式问题） */
  envWarnings: string[];
  /** 人可读的配置摘要 */
  summary: string;
}

/**
 * 加载 .env 并读配置。配置无效时抛 ConfigError，消息面向使用者。
 */
export function bootstrap(envFilePath?: string): BootstrapResult {
  const path = resolve(envFilePath ?? process.env.AGENT_ENV_FILE ?? ".env");
  const file = loadEnvFile(path);
  const { applied, skipped } = applyEnvFile(file.values);

  const config = loadConfig();
  return {
    config,
    envFound: file.found,
    envApplied: applied,
    envSkipped: skipped,
    envWarnings: file.warnings,
    summary: describeConfig(config),
  };
}

/**
 * 配置失败时的友好提示。
 *
 * 目标是让人看完就知道该做什么，而不是只知道「错了」。
 */
export function formatConfigError(err: unknown, result?: Partial<BootstrapResult>): string {
  if (!(err instanceof ConfigError)) {
    return err instanceof Error ? err.message : String(err);
  }

  const lines = [`配置错误：${err.message}`, ""];

  if (result?.envFound === false) {
    lines.push("没有找到 .env 文件。最省事的做法：");
    lines.push("");
    lines.push("  cp .env.example .env");
    lines.push("");
    lines.push(".env.example 里默认就是免密车道（kilo-free），不需要任何 key。");
    lines.push("");
  }

  if (result?.envWarnings && result.envWarnings.length > 0) {
    lines.push(".env 解析警告：");
    for (const w of result.envWarnings) lines.push(`  ${w}`);
    lines.push("");
  }

  lines.push("也可以直接用环境变量，例如：");
  lines.push("");
  lines.push("  AGENT_PRESET=kilo-free AGENT_MODEL=kilo-auto/free npm run chat");
  lines.push("");
  lines.push(`可用预设：${Object.keys(PRESETS).join(" / ")}`);

  return lines.join("\n");
}
