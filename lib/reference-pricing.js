// 参考站（省省AI）模型广场价格归一化。
// 口径：/pricing“全部供应商”视图 = 每个模型可用分组中的最低分组倍率 × 模型基础美元价。
// 输入/输出按每百万 Token；quota_type=1 为按次；quota_type=2 为视频按秒。

export const REFERENCE_PRICING_URL = 'https://tokenshengsheng.com/api/pricing';
export const REFERENCE_PRICING_PAGE = 'https://tokenshengsheng.com/pricing';

const round = (value, digits = 8) => {
  if (!Number.isFinite(value)) return null;
  const p = 10 ** digits;
  return Math.round((value + Number.EPSILON) * p) / p;
};
const num = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

function minGroupRatio(model, groupRatios) {
  const groups = Array.isArray(model.enable_groups) ? model.enable_groups : [];
  if (!groups.length) return 1;
  const ratios = groups.map((g) => {
    const n = num(groupRatios[g]);
    return n !== null && n >= 0 ? n : 1;
  });
  return ratios.length ? Math.min(...ratios) : 1;
}

function normalizeTokenPrices(model, groupRatio) {
  const baseInput = (num(model.model_ratio) ?? 0) * 2 * groupRatio;
  const baseOutput = baseInput * (num(model.completion_ratio) ?? 1);
  const cacheRead = num(model.cache_ratio) === null ? null : baseInput * num(model.cache_ratio);
  const cacheWrite = num(model.create_cache_ratio) === null ? null : baseInput * num(model.create_cache_ratio);
  const tiers = (Array.isArray(model.pricing_tiers) ? model.pricing_tiers : []).map((tier) => ({
    aboveInputTokens: num(tier.above_input_tokens) ?? 0,
    inputPerMillion: round(baseInput * (num(tier.input_multiplier) ?? 1)),
    outputPerMillion: round(baseOutput * (num(tier.output_multiplier) ?? 1)),
    cacheReadPerMillion: cacheRead === null ? null : round(cacheRead * (num(tier.cache_multiplier) ?? 1)),
    cacheWritePerMillion: cacheWrite === null ? null : round(cacheWrite * (num(tier.write_multiplier) ?? 1)),
  }));
  return {
    inputPerMillion: round(baseInput),
    outputPerMillion: round(baseOutput),
    cacheReadPerMillion: cacheRead === null ? null : round(cacheRead),
    cacheWritePerMillion: cacheWrite === null ? null : round(cacheWrite),
    tiers,
  };
}

/**
 * 将参考站 /api/pricing 返回的数据转成紧凑、可持久化的价格快照。
 * 不保存 API Key（参考站 API 为公开行情接口）。
 */
export function normalizeReferencePricing(payload, fetchedAt = new Date().toISOString()) {
  if (!payload || !Array.isArray(payload.data)) throw new Error('参考站价格数据格式不符合预期');
  const groupRatios = payload.group_ratio && typeof payload.group_ratio === 'object' ? payload.group_ratio : {};
  const vendorMap = new Map((payload.vendors || []).map((v) => [v.id, v.name]));
  const models = [];
  for (const model of payload.data) {
    const name = String(model.model_name || '').trim();
    if (!name) continue;
    const quotaType = Number(model.quota_type) || 0;
    const groupRatio = minGroupRatio(model, groupRatios);
    const item = {
      model: name,
      vendor: vendorMap.get(model.vendor_id) || '其他',
      vendorId: model.vendor_id ?? null,
      quotaType,
      billing: quotaType === 1 ? 'call' : quotaType === 2 ? 'video' : 'token',
      groupRatio: round(groupRatio),
      supportedEndpointTypes: Array.isArray(model.supported_endpoint_types) ? model.supported_endpoint_types : [],
      usd: {},
    };
    if (quotaType === 1) {
      item.usd.perCall = round((num(model.model_price) ?? 0) * groupRatio);
    } else if (quotaType === 2) {
      const video = {};
      for (const [resolution, price] of Object.entries(model.video_second_prices || {})) {
        const n = num(price);
        if (n !== null) video[resolution] = round(n * groupRatio);
      }
      item.usd.videoSecond = video;
    } else {
      item.usd = normalizeTokenPrices(model, groupRatio);
    }
    if (model.seedance_pricing) item.seedancePricing = model.seedance_pricing;
    models.push(item);
  }
  if (!models.length) throw new Error('参考站未返回任何模型价格');
  return {
    source: REFERENCE_PRICING_PAGE,
    api: REFERENCE_PRICING_URL,
    fetchedAt,
    pricingVersion: payload.pricing_version || null,
    currency: 'USD',
    priceBasis: 'all-groups-min',
    models,
  };
}

// 将 USD 价格结构按同一倍率换算为人民币；保留 null 字段以便前端判断是否展示。
export function scaleMarketPrices(usd, multiplier) {
  if (!usd) return {};
  const out = {};
  for (const [key, value] of Object.entries(usd)) {
    if (key === 'tiers') {
      out.tiers = (value || []).map((tier) => {
        const row = { aboveInputTokens: tier.aboveInputTokens };
        for (const f of ['inputPerMillion', 'outputPerMillion', 'cacheReadPerMillion', 'cacheWritePerMillion']) {
          row[f] = tier[f] == null ? null : round(tier[f] * multiplier);
        }
        return row;
      });
    } else if (key === 'videoSecond') {
      out.videoSecond = {};
      for (const [resolution, price] of Object.entries(value || {})) out.videoSecond[resolution] = round(price * multiplier);
    } else if (typeof value === 'number') {
      out[key] = round(value * multiplier);
    } else {
      out[key] = value;
    }
  }
  return out;
}
