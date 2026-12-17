#!/usr/bin/env node
/**
 * Refresh the public model directory from https://7777777api.com/pricing.
 * Only model identifiers, vendors and endpoint capabilities are kept.
 * Pricing fields are deliberately excluded.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_PAGE = 'https://7777777api.com/pricing';
const SOURCE_API = 'https://7777777api.com/api/pricing';
const OUTPUT = path.join(ROOT, 'public', 'model-catalog.json');

const ENDPOINT_LABELS = {
  openai: 'OpenAI 兼容',
  'openai-response': 'Responses',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  'image-generation': '图像生成',
  'audio-speech': '语音',
};
const ENDPOINT_ORDER = Object.keys(ENDPOINT_LABELS);

const response = await fetch(SOURCE_API, {
  headers: {
    'accept': 'application/json',
    'user-agent': 'MinMaxAI-Model-Catalog/1.0 (+manual refresh)',
  },
});
if (!response.ok) {
  throw new Error(`模型目录来源请求失败: HTTP ${response.status}`);
}

const payload = await response.json();
if (!payload || !Array.isArray(payload.data)) {
  throw new Error('模型目录来源返回格式不符合预期');
}

const vendorNames = new Map(
  (payload.vendors || [])
    .filter((vendor) => vendor && vendor.id !== undefined)
    .map((vendor) => [vendor.id, String(vendor.name || '').trim()])
    .filter(([, name]) => name),
);
const endpointRank = (type) => {
  const index = ENDPOINT_ORDER.indexOf(type);
  return index === -1 ? ENDPOINT_ORDER.length : index;
};

const modelsByName = new Map();
for (const raw of payload.data) {
  const name = String(raw?.model_name || '').trim();
  if (!name) continue;
  const vendor = vendorNames.get(raw?.vendor_id) || '未分类';
  const endpoints = [...new Set(
    (Array.isArray(raw?.supported_endpoint_types) ? raw.supported_endpoint_types : [])
      .map((type) => String(type || '').trim())
      .filter(Boolean),
  )].sort((a, b) => endpointRank(a) - endpointRank(b));

  const existing = modelsByName.get(name);
  if (existing) {
    if (existing.vendor === '未分类' && vendor !== '未分类') existing.vendor = vendor;
    existing.endpoints = [...new Set([...existing.endpoints, ...endpoints])]
      .sort((a, b) => endpointRank(a) - endpointRank(b));
    continue;
  }
  modelsByName.set(name, { name, vendor, endpoints });
}

const models = [...modelsByName.values()].sort((a, b) =>
  a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }));
const vendorCounts = new Map();
for (const model of models) {
  vendorCounts.set(model.vendor, (vendorCounts.get(model.vendor) || 0) + 1);
}
const vendors = [...vendorCounts.keys()].sort((a, b) =>
  (vendorCounts.get(b) - vendorCounts.get(a)) || a.localeCompare(b, 'zh-CN'));
const endpointTypes = [...new Set(models.flatMap((model) => model.endpoints))]
  .sort((a, b) => endpointRank(a) - endpointRank(b));

const catalog = {
  updatedAt: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date()),
  source: SOURCE_PAGE,
  sourceApi: SOURCE_API,
  stats: {
    models: models.length,
    vendors: vendors.length,
    endpoints: endpointTypes.length,
  },
  vendors,
  endpointLabels: Object.fromEntries(endpointTypes.map((type) => [type, ENDPOINT_LABELS[type] || type])),
  models,
};

await fs.mkdir(path.dirname(OUTPUT), { recursive: true });
await fs.writeFile(OUTPUT, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
console.log(`模型目录已更新：${models.length} 个模型，${vendors.length} 个厂商，${endpointTypes.length} 类接口`);
