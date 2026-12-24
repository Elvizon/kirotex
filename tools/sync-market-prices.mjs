#!/usr/bin/env node
/**
 * 从省省AI 模型广场公开接口抓取全部模型价格，归一化后写入 public/market-prices.json。
 * 口径：/pricing 默认“全部供应商”视图，按每个模型可用分组中的最低倍率折算成美元价。
 * 运行：npm run market:prices
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REFERENCE_PRICING_URL, normalizeReferencePricing } from '../lib/reference-pricing.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(ROOT, 'public', 'market-prices.json');

const response = await fetch(REFERENCE_PRICING_URL, {
  headers: {
    accept: 'application/json',
    'user-agent': 'MinMaxAI-Market-Prices/1.0 (+manual refresh)',
  },
  signal: AbortSignal.timeout(30000),
});
if (!response.ok) throw new Error(`参考站价格请求失败: HTTP ${response.status}`);
const payload = await response.json();
const snapshot = normalizeReferencePricing(payload);
await fs.writeFile(OUTPUT, JSON.stringify(snapshot, null, 2), 'utf8');
console.log(`[market-prices] 已同步 ${snapshot.models.length} 个模型（${snapshot.pricingVersion || '无版本'}） → ${OUTPUT}`);
