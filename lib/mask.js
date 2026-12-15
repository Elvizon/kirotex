// PII 脱敏：日志落盘前对敏感信息做占位符替换。
// 学习版用正则实现（对应 Requesty Guardrails 的 PII 掩码思路），
// 掩码可能误伤正常文本，仅用于演示/自用场景。
const EMAIL_RE = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const PHONE_RE = /\b1[3-9]\d{9}\b/g; // 中国大陆手机号
const CARD_RE = /\b(?:\d[ -]?){13,19}\b/g; // 13-19 位卡号（含空格/连字符）

export function maskPii(text, maxLen = 1200) {
  if (!text) return '';
  const t = String(text).slice(0, maxLen);
  return t
    .replace(EMAIL_RE, '[EMAIL]')
    .replace(PHONE_RE, '[PHONE]')
    .replace(CARD_RE, '[CARD]');
}
