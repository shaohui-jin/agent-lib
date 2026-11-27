/**
 * 列出免密车道当前可用的免费模型。
 *
 * 免密车道的模型清单由上游随时增删，所以这不该是硬编码的常量，
 * 而是一个随时可跑的探测脚本。配置示例里也不写死模型名，
 * 原因就在这里。
 */

interface ModelRow {
  id: string;
  isFree?: boolean;
  pricing?: { prompt?: string; completion?: string };
}

const targets: { name: string; url: string; headers?: Record<string, string> }[] = [
  {
    name: "kilo-free",
    url: "https://api.kilo.ai/api/gateway/models",
  },
  {
    name: "opencode-free",
    url: "https://opencode.ai/inference/v1/models",
    headers: { authorization: "Bearer public" },
  },
];

/** pricing 为负值表示免费（Kilo 的约定） */
function isFreeByPricing(row: ModelRow): boolean {
  const p = row.pricing?.prompt;
  return p === "-1" || p === "-1.0";
}

for (const target of targets) {
  console.log(`\n=== ${target.name} ===`);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    const response = await fetch(target.url, {
      ...(target.headers ? { headers: target.headers } : {}),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!response.ok) {
      console.log(`  HTTP ${response.status}`);
      continue;
    }

    const payload = (await response.json()) as { data?: ModelRow[] };
    const rows = payload.data ?? [];
    console.log(`  共 ${rows.length} 个模型`);

    const free = rows.filter((r) => r.isFree === true || isFreeByPricing(r));
    if (free.length === 0) {
      console.log("  没有标记免费的模型（可能需要登录或用 x-* 指纹）");
    } else {
      console.log(`  免费 ${free.length} 个：`);
      for (const r of free.slice(0, 20)) console.log(`    ${r.id}`);
    }

    // 顺带看几个可能无凭据可用的
    const auto = rows.filter((r) => /auto|free/i.test(r.id)).slice(0, 8);
    if (auto.length > 0) {
      console.log("  含 auto/free 字样的：");
      for (const r of auto) {
        console.log(`    ${r.id}${r.isFree ? "  [isFree]" : ""}`);
      }
    }
  } catch (err) {
    console.log(`  失败：${err instanceof Error ? err.message : String(err)}`);
  }
}
