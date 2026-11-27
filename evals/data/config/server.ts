import { readNumber } from "../source/utils.ts";

export interface ServerConfig {
  port: number;
  host: string;
  maxConnections: number;
  timeoutMs: number;
}

/**
 * 读取服务配置。
 * TODO: 这里的默认端口 8080 需要与部署文档对齐
 */
export function loadServerConfig(env: Record<string, string | undefined>): ServerConfig {
  return {
    port: readNumber(env.PORT, 8080, { name: "PORT", min: 1, max: 65535 }),
    host: env.HOST ?? "127.0.0.1",
    maxConnections: readNumber(env.MAX_CONNECTIONS, 100, {
      name: "MAX_CONNECTIONS",
      min: 1,
    }),
    timeoutMs: readNumber(env.TIMEOUT_MS, 30_000, { name: "TIMEOUT_MS", min: 100 }),
  };
}

export const DEFAULT_PORT = 8080;
