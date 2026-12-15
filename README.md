# ⚡ AI 聚合中转站（学习用迷你 New-API）

一个**零依赖、纯 Node.js** 实现的 AI 模型聚合中转站，把 DeepSeek、千问、智谱、Kimi、硅基流动等各家平台的 API Key 统一管理起来，对外只暴露**一个 OpenAI 兼容入口 + 一把统一令牌**。任何支持 OpenAI 格式的客户端（NextChat、Chatbox、Cherry Studio、OpenAI SDK、Cursor 等）都能直接接入，自由切换所有已接入模型。

> 本项目的架构思想来自文章[《告别各大AI平台APIKey！星哥教你用一键搭建AI模型聚合中心》](https://cloud.tencent.com.cn/developer/article/2789374)介绍的 **New-API**：渠道（Channel）→ 令牌（Token）→ 统一入口。本项目是它的**零依赖学习版**，代码即文档，每一行都能读懂、可魔改。
> 界面设计参照 [New-API](https://github.com/QuantumNous/new-api) 开源前端（AGPL-3.0）与其部署实例（如 [key.wenwen-ai.com](https://key.wenwen-ai.com) / APIPro）：
> **公开落地首页**（Hero 大标题 + 终端演示 + 滚动统计 + Bento 特性 + 价格表 + 三步接入 + CTA）与**控制台**（侧边栏 + 顶部额度栏 + 仪表盘图表 + 模型价格 + 兑换码充值）。

---

## 功能一览

| 功能 | 说明 |
|---|---|
| **公开落地首页** | `/` 对外展示：Hero 大标题、终端演示、实时统计滚动、特性栅格、**实时模型价格表**、三步接入、CTA（数据来自 `/api/public/site`，不含任何密钥） |
| **公开模型目录** | `/models`：搜索（300ms 防抖）、价格/渠道数排序、只看收藏（localStorage）、筛选状态写 URL、行点击详情抽屉（渠道价格+curl 示例+试试此模型） |
| **多用户体系** | 用户名+密码登录；管理员建号 / **邀请码自助注册**（一次性码）；角色隔离（普通用户看不到渠道/策略/用户/邀请码管理）；停用用户其令牌立即失效 |
| **每用户独立额度池** | 扣费按令牌所属用户额度池；用户用兑换码（卡密）充值到自己账户；管理员可对任意用户手动充值/设额度/重置密码 |
| 统一 OpenAI 兼容入口 | `/v1/chat/completions`、`/v1/embeddings`、`/v1/models` |
| 渠道管理 | 集中保存各平台 BaseURL + API Key + 模型列表，内置 8 个平台预设 |
| 令牌管理 | 一键生成 `sk-` 开头的统一 Key，可限定渠道；支持**额度上限+重置周期（日/周/月）+过期时间+RPM/TPM 限流**，超限 429 / 过期 401 结构化错误（limit_source/remaining/reset_at） |
| **额度计费** | 每用户独立额度池，按模型倍率扣费，余额不足返回 402（附用户与充值引导）；成功请求不重复计费 |
| **限流** | 每令牌 RPM（每分钟请求数）/ TPM（每分钟 Token 数）内存滑动窗口，超限 429 + Retry-After |
| **并排 Playground** | 控制台新页：同一 Prompt 并发 2-4 路模型流式输出并排对比，每路可单独停止；显示 TTFT/耗时/实际服务渠道/尝试次数/tokens；走自己的令牌**正常计费**并写入使用明细，附 AI 内容免责声明 |
| **省钱计算器** | 首页新区块：选模型+月用量 → 官方参考价 vs 本站价（1 额度 = 0.01 元演示口径）→ 月省/年省金额 + 全网模型节省率比价表（官方价为演示估算，明确标注非实时） |
| **第三方接入指南** | 控制台「使用文档」页：Codex CLI / Dify / NextChat / Chatbox / Cherry Studio / OpenAI SDK 分步配置卡（含动态 Base URL 代码块）；Claude Code 需 Anthropic 协议已如实说明 |
| **设计质感包** | 状态徽章体系（ok/info/warn/err/neutral）、**Cmd+K 命令面板**（页面/渠道/令牌/策略/模型模糊跳转，避让中文输入法）、骨架屏加载态、额度燃烧进度条、全站焦点环 |
| **模型价格表** | 每模型输入/输出倍率，可自定义覆盖（New-API 同款概念） |
| **兑换码 / 充值** | 生成兑换码 → 兑换充值，模拟真实中转站的充值流程 |
| **命名路由策略** | `model: "policy/xxx"` 引用持久化策略（failover 顺序回退 / weighted 权重负载），转发时重写为步骤实际模型，响应透出 `X-Provider-Served` / `X-Gateway-Attempts` / `X-Gateway-Policy` |
| SSE 流式透传 | 聊天流式输出逐字节透传，客户端秒回首个字 |
| 故障转移 | 同一模型配置多个渠道，上游挂了自动切换下一个（渠道级 + 策略级两层） |
| 轮询路由 | 同模型多渠道时按轮询分散负载 |
| 日志与统计 | 每条日志含 TTFT 首字节耗时、finish_reason、尝试次数、请求/响应预览；行点击详情抽屉；按模型/渠道/令牌多维聚合+成本占比条形；CSV 导出；7 日图表 |
| **PII 脱敏** | 日志落盘前对邮箱/手机号/卡号做占位符掩码（`lib/mask.js`），降低数据留存合规风险 |
| **控制台界面** | New-API 风格：登录页、侧边栏、仪表盘图表、价格表、令牌/兑换码/充值/明细/文档/设置 |
| 零依赖 | 只用 Node.js 内置模块，`node server.js` 直接跑，无需 npm install |

## 快速开始

要求：Node.js ≥ 18（本机验证环境 v24）。

```bash
cd ai-gateway
node server.js
```

启动后终端会打印：

```
==============================================================
  AI 聚合中转站已启动（学习用迷你 New-API）
  管理后台: http://127.0.0.1:3000/
  统一 API 地址: http://127.0.0.1:3000/v1
 管理员账号: admin（密码用 ADMIN_PASSWORD 环境变量设置/重置；未设置时沿用上次保存值）
==============================================================
```

浏览器访问 `http://127.0.0.1:3000/` 是**公开落地首页**（无需登录），`http://127.0.0.1:3000/console` 是**管理控制台**（用户名+密码登录）。
`http://127.0.0.1:3000/models` 是**公开模型目录**。

Windows 也可以直接双击 [`start.bat`](./start.bat)。

### 三步跑通全链路

1. **加渠道**：登录控制台 →「渠道管理」页 → 选择平台预设（如 DeepSeek）→ 填上你在该平台申请的 API Key → 点「测试连通性」→「保存渠道」。
2. **开用户**（单 Key 拆多客户）：「用户管理」直接创建，或「邀请码」页生成邀请码让朋友在登录页自助注册。
3. **建令牌**：自己（或用户）在「令牌」页创建 → **立即复制弹出的 `sk-...` Key（只显示一次）** → 按需设置额度上限/RPM/TPM/过期时间。
4. **充值**：管理员在「兑换码」页生成卡密 → 用户在自己账号的「兑换码」页兑换到账；管理员也可在「充值管理」直接给任意用户加额度。
5. **调接口**：

```bash
curl http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-你的令牌Key" \
  -H "Content-Type: application/json" \
  -d '{"model": "deepseek-chat", "messages": [{"role": "user", "content": "你好"}]}'
```

Python / Node.js / 图形客户端的完整示例在后台「接入指南」页里，一键复制。

### 没有真实 API Key 也能玩

```bash
node mock-upstream.js        # 启动一个本地假 OpenAI 服务（127.0.0.1:11434/v1）
```

然后在「渠道」页添加：类型 `openai`、Base URL `http://127.0.0.1:11434/v1`、Key 随便填、模型填 `mock-gpt-4o`。全链路（渠道 → 令牌 → 转发 → 日志）即可跑通，适合拿来学习调试。

## 项目结构

```
ai-gateway/
├── server.js              # 主程序：HTTP 路由 / 鉴权 / 渠道路由 / SSE 转发 / 计费 / 管理 API
├── mock-upstream.js       # Mock 上游：本地假 OpenAI 服务（测试、学习用）
├── lib/
│   ├── store.js           # 零依赖 JSON 存储（原子写、防抖落盘、密码哈希、日志统计）
│   ├── providers.js       # 渠道预设 + 默认模型倍率
│   └── adapters.js        # 渠道适配层：请求头/请求体转换、usage 提取（扩展点）
│   └── mask.js            # PII 脱敏（邮箱/手机号/卡号占位符）
├── public/
│   ├── home.html          # 公开落地首页（参照 New-API 默认首页：Hero/终端/统计/特性/价格表/CTA）
│   ├── models.html        # 公开模型目录页（搜索/排序/收藏/详情抽屉）
│   └── index.html         # 管理控制台（/console，单文件，无构建）
├── test/smoke-test.mjs    # 端到端冒烟测试（46 项断言，无需外部服务）
├── deploy/docker-compose.newapi.yml  # 原版 New-API 生产部署参考（对应文章方案）
├── Dockerfile             # 本项目的容器化（可选）
├── data/store.json        # 运行后生成：渠道/令牌/日志/额度数据
└── start.bat              # Windows 一键启动
```

## 工作原理（学习重点）

1. **请求进来**：`POST /v1/chat/completions` → 从 `Authorization: Bearer sk-...` 找到令牌（Token）。
2. **模型路由**：按请求的 `model` 找出「启用中 + 模型匹配 + 令牌有权使用」的渠道，同一模型多渠道时**轮询**选一个，失败自动**故障转移**到下一个（最多 3 次尝试）。若 `model` 以 `policy/` 开头，则按**命名路由策略**逐步骤执行（failover 顺序回退 / weighted 加权入口），转发时把 model 重写为步骤实际模型，并在响应头透出服务渠道与尝试次数。
3. **额度计费与限额**：请求前依次检查令牌过期（401）、令牌周期额度（429）、RPM/TPM 限流（429，附 Retry-After）、**所属用户额度池**（402，附用户与充值引导）；成功后按模型倍率从用户额度池扣费——`费用 = ceil((输入Token×输入倍率 + 输出Token×输出倍率) / 100)`，其中 **1 额度 = 100 tokens**，同时累计令牌周期用量与分钟级 Token 计数。
4. **协议适配**：`lib/adapters.js` 把统一请求翻译成上游格式——目前所有预设平台都是 OpenAI 兼容协议，只需换请求头；接入非 OpenAI 协议平台时在这里加一个分支即可。
5. **响应回传**：流式请求把上游的 SSE 逐块透传（客户端断开时中止上游，不浪费额度）；非流式整体收集后透传。结尾从响应里提取 `usage` 记账。
6. **记账**：每次请求写日志（模型/渠道/令牌/用户/耗时/TTFT/费用/尝试次数/成败 + 脱敏后的请求/响应预览），按天累计统计，支持按模型/渠道/令牌多维聚合与 CSV 导出，驱动控制台的图表与「使用明细」。普通用户只能看到自己令牌产生的日志与统计。

**扩展练习**（建议自己动手）：

- 给令牌加独立额度/过期时间（现在是站点统一额度池，New-API 是用户级额度）；
- 给渠道加权重或按「可用率」智能路由（现在是最简单的轮询）；
- 在 adapters.js 里接入 Anthropic Messages 协议（非 OpenAI 格式的平台）；
- 把 JSON 存储换成 SQLite（`node:sqlite` 内置模块即可）；
- 接入真实支付（充值页目前是学习演示，点击直接到账）；
- 用 Dockerfile 打包后部署到你的服务器 / NAS。

## 内置平台预设

| 平台 | Base URL | 说明 |
|---|---|---|
| DeepSeek 深度求索 | `https://api.deepseek.com/v1` | deepseek-chat / deepseek-reasoner |
| 阿里云百炼 DashScope | `https://dashscope.aliyuncs.com/compatible-mode/v1` | qwen-plus / qwen-max 等 |
| Moonshot Kimi | `https://api.moonshot.cn/v1` | moonshot-v1 系列 |
| 硅基流动 SiliconFlow | `https://api.siliconflow.cn/v1` | 大量开源模型 |
| 智谱 AI BigModel | `https://open.bigmodel.cn/api/paas/v4` | glm-4 系列 |
| OpenRouter | `https://openrouter.ai/api/v1` | 聚合海外模型 |
| Ollama 本地模型 | `http://localhost:11434/v1` | 无需 Key |
| 自定义 OpenAI 兼容 | 自填 | 任何兼容接口 |

## 测试

```bash
node test/smoke-test.mjs
```

18 项断言覆盖：鉴权、渠道增删改、连通性测试、令牌生命周期、模型聚合、非流式/流式对话、SSE usage 记账、坏渠道故障转移、全渠道故障 502、日志统计、embeddings 透传、主页访问。全部在同进程内完成，不需要网络和真实 Key。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口（和原版 New-API 默认端口一致） |
| `HOST` | `127.0.0.1` | 监听地址（仅本机；要局域网访问改 `0.0.0.0`） |
| `STORE` | `./data/store.json` | 数据文件路径 |
| `ADMIN_PASSWORD` | 首次随机生成 | 设置/重置管理后台密码 |

## 与两篇参考文章的关系

**文章一《告别各大AI平台APIKey！》** 用的是 New-API + Docker 一键部署。本机没有 Docker 时可以直接跑本项目（零依赖）；有 Linux 服务器/NAS 想上生产时，把 [`deploy/docker-compose.newapi.yml`](./deploy/docker-compose.newapi.yml) 拿去 `docker compose up -d` 即可，默认账号 `root` / 密码 `123456`，**首次登录务必修改**。

**文章二《星哥手把手教你自建AI中转站》** 用的 sub2api 是把 ChatGPT 的 **Web 订阅额度**转成 API 供 CLI 工具调用。这种方式违反 OpenAI 服务条款、有封号风险，且必须部署在海外节点，因此**本项目没有实现它**。如果你手里有 ChatGPT Web 订阅又需要 API，正规做法是使用 OpenAI 官方 API 或支持 Web 登录的正规代理服务，请自行评估风险后再决定。

## 安全提示（很重要）

- 管理后台默认只监听 `127.0.0.1`，仅本机可访问；改成 `0.0.0.0` 前务必修改默认密码并考虑反向代理 + HTTPS。
- 各平台的 API Key 明文存放在本地 `data/store.json`，请勿把该文件提交到任何仓库（已加入 .gitignore）。
- 令牌 Key 只显示一次；泄露后立即在后台停用/删除并重建。
- 本项目定位是**个人学习与自用**。对外提供付费中转服务涉及各平台服务条款与相关法规，请自行了解并遵守。

## 常见问题

**Q: 后台打不开？** 确认 `node server.js` 的终端还开着、端口没被占。端口占用会打印换端口提示：`$env:PORT=3001; node server.js`。

**Q: 客户端报 404 model_not_found？** 到「渠道」页确认该渠道启用了、模型名拼写与平台完全一致（硅基流动等是 `厂商/模型名` 格式）。

**Q: 报 401 invalid_api_key？** 客户端填的应该是**中转站令牌**的 `sk-...`，而不是平台的 Key；令牌在「令牌」页创建。

**Q: 用户注册报「邀请码无效」？** 邀请码一次性使用，且需管理员先在「邀请码」页生成。管理员也可以直接在「用户管理」页创建账号。

**Q: 用户额度用完了怎么充值？** 用户用自己的账号在「兑换码」页输入管理员发放的卡密；管理员在「充值管理」页可为任意用户手动加额度。

**Q: 停用了用户，他的 Key 还能用吗？** 不能。停用用户后其名下所有令牌立即失效（401），恢复启用后自动恢复。

**Q: 流式输出没问题但 Token 统计是 0？** 部分平台（如某些国内兼容接口）不在流式响应里返回 usage，属正常现象；可在 adapters.js 里按需加本地估算。
