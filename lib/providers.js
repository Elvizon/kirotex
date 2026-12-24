// 渠道预设：常见 AI 平台的开箱即用配置。
// 大部分国内平台都提供 OpenAI 兼容接口，因此 type 统一为 "openai"；
// 保留 type 字段是为了以后扩展需要特殊请求格式的平台（学习扩展点）。
export const PROVIDER_PRESETS = [
  {
    id: 'hunyuan',
    name: '腾讯云混元 Hunyuan',
    type: 'openai',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    models: ['hunyuan-turbos-latest', 'hunyuan-t1-latest', 'hunyuan-turbo', 'hunyuan-pro', 'hunyuan-lite', 'hunyuan-standard', 'hunyuan-vision'],
    needKey: true,
    docs: 'https://console.cloud.tencent.com/hunyuan',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek 深度求索',
    type: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    needKey: true,
    docs: 'https://platform.deepseek.com',
  },
  {
    id: 'dashscope',
    name: '阿里云百炼 DashScope',
    type: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-plus', 'qwen-turbo', 'qwen-max', 'qwen-long'],
    needKey: true,
    docs: 'https://bailian.console.aliyun.com',
  },
  {
    id: 'moonshot',
    name: 'Moonshot 月之暗面 Kimi',
    type: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: ['moonshot-v1-8k', 'moonshot-v1-32k', 'kimi-k2-turbo-preview'],
    needKey: true,
    docs: 'https://platform.moonshot.cn',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    type: 'openai',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct', 'THUDM/glm-4-9b-chat'],
    needKey: true,
    docs: 'https://siliconflow.cn',
  },
  {
    id: 'zhipu',
    name: '智谱 AI BigModel',
    type: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4-plus', 'glm-4-flash', 'glm-4-air'],
    needKey: true,
    docs: 'https://open.bigmodel.cn',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter（聚合海外模型）',
    type: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [],
    needKey: true,
    docs: 'https://openrouter.ai',
  },
  {
    id: 'tokenshengsheng',
    name: '省省AI（tokenshengsheng）',
    type: 'openai',
    baseUrl: 'https://tokenshengsheng.com/v1',
    models: [],
    needKey: true,
    docs: 'https://tokenshengsheng.com/pricing',
  },
  {
    id: 'ollama',
    name: 'Ollama 本地模型（无需 Key）',
    type: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    models: ['qwen2.5:7b', 'llama3.1:8b'],
    needKey: false,
    docs: 'https://ollama.com',
  },
  {
    id: 'custom',
    name: '自定义 OpenAI 兼容接口',
    type: 'openai',
    baseUrl: '',
    models: [],
    needKey: false,
    docs: '',
  },
];

export function presetById(id) {
  return PROVIDER_PRESETS.find((p) => p.id === id) || null;
}

// 默认倍率（学习演示用，非真实定价）：未知模型按 1.0 倍计费。
// 计费口径：1 额度 = 100 tokens；每百万 Token 消耗 = 倍率 × 10000 额度。
// 后台「模型价格」页可随时按模型覆盖。
export const DEFAULT_PRICING = {
  'hunyuan-turbos-latest': { input: 0.3, output: 1.1 },
  'hunyuan-t1-latest': { input: 0.6, output: 2.2 },
  'hunyuan-turbo': { input: 0.3, output: 1.1 },
  'hunyuan-pro': { input: 0.9, output: 2.7 },
  'hunyuan-lite': { input: 0.05, output: 0.15 },
  'hunyuan-standard': { input: 0.15, output: 0.6 },
  'hunyuan-vision': { input: 0.6, output: 2.2 },
  'deepseek-chat': { input: 0.3, output: 1.1 },
  'deepseek-reasoner': { input: 0.6, output: 2.2 },
  'qwen-turbo': { input: 0.3, output: 0.6 },
  'qwen-plus': { input: 0.8, output: 2 },
  'qwen-max': { input: 2.4, output: 9.6 },
  'qwen-long': { input: 0.5, output: 2 },
  'moonshot-v1-8k': { input: 1.2, output: 1.2 },
  'moonshot-v1-32k': { input: 2.4, output: 2.4 },
  'kimi-k2-turbo-preview': { input: 0.6, output: 2.5 },
  'glm-4-plus': { input: 5, output: 5 },
  'glm-4-flash': { input: 0.1, output: 0.1 },
  'glm-4-air': { input: 0.1, output: 0.1 },
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'claude-sonnet-4': { input: 3, output: 15 },
};
