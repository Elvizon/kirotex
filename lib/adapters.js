// 渠道适配层：把统一请求转换成上游平台的格式。
// 目前所有预设平台都是 OpenAI 兼容协议，只需要处理请求头差异。
// 如果以后要接入非 OpenAI 协议的平台（如 Anthropic Messages API），
// 在这里新增一个 type 分支即可——这就是 New-API 等网关的「渠道适配」思想。

export function buildHeaders(channel, body) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: body && body.stream ? 'text/event-stream' : 'application/json',
  };
  // Ollama 本地服务不鉴权，不发送 Authorization 头
  if (channel.type !== 'ollama' && channel.apiKey) {
    headers.Authorization = 'Bearer ' + channel.apiKey;
  }
  return headers;
}

// 请求体转换钩子：默认透传（OpenAI 兼容平台无需改动）
export function transformRequestBody(channel, body) {
  return body;
}

// 拼接上游地址：baseUrl 以 /v1 结尾时直接使用，否则补全
export function joinUpstreamUrl(baseUrl, path) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  return base + path; // path 形如 "/chat/completions"
}

// 从（可能是流式拼接的）响应文本中提取 usage
export function extractUsage(text) {
  const m = text.match(/"usage"\s*:\s*\{[^}]*\}/g);
  if (!m) return { promptTokens: 0, completionTokens: 0 };
  const usage = m[m.length - 1];
  const p = usage.match(/"prompt_tokens"\s*:\s*(\d+)/);
  const c = usage.match(/"completion_tokens"\s*:\s*(\d+)/);
  return {
    promptTokens: p ? parseInt(p[1], 10) : 0,
    completionTokens: c ? parseInt(c[1], 10) : 0,
  };
}

// 从响应文本提取最后的 finish_reason（流式与非流式通用）
export function extractFinishReason(text) {
  const m = text.match(/"finish_reason"\s*:\s*"([^"]*)"/g);
  if (!m || !m.length) return null;
  const last = m[m.length - 1].match(/"finish_reason"\s*:\s*"([^"]*)"/);
  return last ? last[1] : null;
}
