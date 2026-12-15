# 五站点前端模块移植分析报告

> 分析对象：vercel.com / openrouter.ai / gptproto.com / requesty.ai / edenai.co
> 目标站点：本工作区 `ai-gateway`（零依赖 Node.js 学习用 AI 聚合中转站）
> 分析方法：5 个并行子代理实际抓取各站首页/关键子页/文档站 + 官方文档佐证；主站为 JS SPA 时用文档站与搜索快照交叉还原，并逐项标注了证据等级。
> 生成时间：2026-12-14

---

## 0. 结论速览

1. **五个站分三类**：直接同类（OpenRouter / Requesty / GPTProto / Eden AI 都是 AI 网关）与平台质感参照（Vercel 云平台）。
2. **最有移植价值的共识三件套**（5 份报告反复命中）：
   - **命名路由策略**（`model="policy/xxx"`，主链+重试+fallback 链可保存可复用，替代现在硬编码的轮询+故障转移）；
   - **请求日志详情 + 代理层补字段**（SSE 首包 TTFT、finish_reason、fallback 步数、费用、服务透出响应头）；
   - **模型目录/详情页 + 多模型并排 Playground**（把落地页静态价格表升级为可筛选可分享的目录，模型详情聚合多渠道价格，一键"试试此模型"并发对比）。
3. **明确不做**（共识排除）：真实支付接入、MCP Server（需 npm 工具链）、Batch API、OCR/图像/视频能力、多租户 RBAC、OAuth 登录、AI 问答助手、auto 路由分类器、完整版图表构建器。
4. **合规红线**：不复制"低于官方价/24/7 监控"等营销承诺；日志明文存 prompt 有 PII 风险，**优先做日志脱敏**；数据保留策略标注须注明"演示数据"。

---

## 1. 各站点分页拆解摘要

### 1.1 Vercel（平台质感参照）

抓取证据：vercel.com 首页/导航壳、/pricing、/docs、/docs/ai-gateway、/geist/badge、/geist/colors（官方 Geist 设计系统页直接复用了控制台真实组件）+ 官方 changelog 与登录页截图库佐证。

| 模块 | 交互细节 | 适合度 | 成本 | 风险 |
|---|---|---|---|---|
| 状态徽章体系（Geist Badge） | 8 色 × -subtle 变体、S/M/L 三档、可带图标；语义：绿=健康/红=错误/黄=警告/蓝=信息 | ✅ 适合 | 低 <2h | 无 |
| 命令面板 ⌘K | 搜索+导航+动作，⌘K 开面板；避开中文输入法需判断 `isComposing` | ✅ 适合 | 中 | 低 |
| 设计 token（CSS 变量） | 背景 1/2、组件背景/边框/悬停三级、阴影边框替代投影、8px 间距、负字距大标题、Geist 字体（OFL 开源可自托管） | ✅ 适合 | 中（全局样式重构，需回归两页全部组件） | 样式大改回归成本 |
| 骨架屏 + 完成 toast | 构建中动画、Deployed 2m ago 式状态提示 | ✅ 适合 | 低 | 无 |
| 用量配额条 | 本周期已用占比 + 预计费用、按维度下钻 | ✅ 适合（映射额度进度） | 中（需后端聚合接口） | 无 |
| 请求日志视图 | 等宽字体 + 毫秒时间戳 + 横向 Tabs（详情分区） | ✅ 适合 | 低 | 无 |
| 登录页视觉（居中卡片/折叠次要选项/结果导向标题） | 视觉层可抄；OAuth 栈不适合 | ⚠️ 部分 | 视觉中 / OAuth 高 | 单管理员用不上 OAuth |
| 新用户首任务闭环向导（注册后 ?showCreateKeyModal=auto 自动弹创建 Key） | 范式可抄到"创建首令牌"引导 | ✅ 适合 | 中 | 无 |
| Ask AI 悬浮助手 / 品牌资产下载 | 需对话检索基建；Vercel 版权 | ❌ 不适合 | 高 | 版权 |

### 1.2 OpenRouter（最同类产品，重点参照）

抓取证据：/models（SPA 部分渲染）、/docs/quickstart、/docs/api_reference/limits、/docs/guides/features/activity、/docs/guides/features/zdr、模型详情页 llms.txt、/pricing.md、/docs/llms.txt 等 12 个 URL；/activity /credits /keys 登录后页面由官方文档佐证。

| 模块 | 交互细节 | 适合度 | 成本 | 风险 |
|---|---|---|---|---|
| 模型目录 /models | 模态分组计数标签（9 类）、筛选写 URL（?q=&max_price=&order=）、价格/上下文排序、防抖搜索、卡片含 in/out 价+上下文+Free 标签、星标收藏置顶 | ✅ 适合（降级为按渠道/能力分组；价格排序可做，latency 排序需实测数据） | 中 | 元数据须由渠道配置自动生成，勿手工维护 |
| 模型详情页 | 头部指标条（模态/价格/上下文/发布时间）、Providers 表（各渠道价格+延迟 P50-P99+吞吐+uptime）、路由模式切换（Balanced/Nitro/Floor）、章节锚点导航、curl 示例、llms.txt 机读指南、"Try this model"预填 playground | ⚠️ 部分（P50-P99 先做均值；路由模式=我们的路由策略） | 中 | 标注演示数据 |
| Chat Playground | 多模型并排、同一 prompt 并发 SSE、单路取消、AI 生成免责声明 | ✅ 适合 | 中 | 2-4 路并发 DOM 复杂度 |
| Activity | 四 Tab（Overview/Trends/Explore/Guardrails）：总花费/请求/token/缓存命中率 + Top 排行卡 + 多维分组图表构建器（指标×分组×子分组×rollup，可存命名图表）+ 筛选状态写 URL + CSV 导出 | ⚠️ 部分（多维聚合+URL 状态+CSV 可做；完整 Explore 版 >2 天） | 中-高 | JSON 存储下聚合慢，需后端聚合接口 |
| Credits | 余额+预设档充值+自动充值 auto top-up+平台费+负余额 402 阻断 | ⚠️ 部分（演示版：档位+阈值自动充值模拟+负余额阻断） | 演示低 / 真支付高 | 收款/退款/税务合规 |
| Keys 管理 | 创建弹窗：名称+额度上限+重置周期（日/周/月/永不）+过期时间；密钥仅显示一次；列表含用量/剩余/最后使用/禁用 | ✅ 适合（令牌表补 3 字段+扣费检查） | 低-中 | 无 |
| 结构化限额错误 | 402/429 响应带 limit_source、剩余额度、充值提示；免费层分级限流（20/min、50/day） | ✅ 适合 | 低 | 无 |
| ZDR 数据策略标注 | 三档（零保留/安全保留/保留可训练）×按模型组开关、模型详情标注 | ⚠️ 部分（做"渠道数据策略标注"展示层） | 低 | 标注不实会误导，注明演示 |
| ⌘K 全局搜索（跨文档/模型/供应商，预置 pinned/趋势） | 适合；零依赖手写前缀匹配，中文搜索弱 | ✅ 适合 | 低-中 | 无索引后端 |

### 1.3 GPTProto（AI 网关，主站地区封锁，文档站完整）

抓取证据：docs.gptproto.com 全量可读（quickstart/authentication/模型文档/sitemap.xml 全模型清单）；主站 / /docs /playground /pricing 返回 403（Cloudflare 地区封锁，非宕机）；主页/模型详情/对比页由搜索快照交叉还原（已标注推断成分）。

| 模块 | 交互细节 | 适合度 | 成本 | 风险 |
|---|---|---|---|---|
| 省钱计算器 | 选模型+月用量 → 官方价/OpenRouter/GPTProto 三栏对比 → 年省金额 | ✅ 适合（P0 强候选，纯前端乘法，数据复用现有实时价格表） | 低 <2h | 价格数据须实时 |
| 模型详情卡 | 内嵌 Playground + API Key 代码块 + 场景定价表（个人/团队档×三列）+ FAQ accordion | ✅ 适合（价格表/FAQ 低；内嵌 Playground 中） | 低-中 | Playground 请求需计费防滥用 |
| 第三方接入指南页组 | Claude Code/Codex/Dify/OpenClaw 等"改 baseURL+key"分步页 | ✅ 适合（强推，锚定我们站点） | 低 半天 | 内容与 endpoint 对齐 |
| 文档站信息架构 | 平台→模型→格式→能力四层树形导航、代码四语言 Tab+复制、参数表、On-this-page TOC | ✅ 适合（JSON 数据驱动零依赖可复刻 80%） | 中 1 天 | 内容量大需维护 |
| 充值档位+赠送 | $15/$100/$1000 阶梯 bonus 横幅 | ⚠️ 部分（升级兑换码页为档位选择器+赠送比例展示） | 中 | 金额精度/防负额 |
| 首页三分支入口（浏览器/CLI/代码接入） | 三张入口卡 | ✅ 适合 | 低 | 无 |
| /ai-image /ai-video 生成落地页 | 工作区：提示词→参数→预估费用→生成→历史 | ❌ 不适合（无图像/视频上游） | 高 | 内容审核合规 |
| @gptproto-ai/mcp (npm) | MCP server：模型发现/实时价格/按文档生成请求/异步轮询 | ❌ 不适合现做（需 npm/TS 工具链） | 高 | 违反零依赖约束 |
| 多语言路由 /zh-Hant /ja /fr | 整站 i18n | ❌ 不适合 | 高 | 内容运营成本 |

### 1.4 Requesty（路由/可观测/治理最强参照）

抓取证据：官网首页（含内嵌控制台演示文本）、/pricing、/product/routing、/product/observability、/product/governance、/product/spend-management、/models、docs.requesty.ai 多页。

| 模块 | 交互细节 | 适合度 | 成本 | 风险 |
|---|---|---|---|---|
| 命名路由策略 UI | 一个策略=有序模型列表+类型：failover（429/5xx 转下家）/负载均衡（60/30/10 权重滑块）/latency（实时 TTFT 排名）/advanced（速度/价格/可靠性三权重滑条）/auto（LLM 分类器+pin 60min）；`model="policy/prod-chain"` 接入；策略嵌套；trace_id 粘滞 | ⚠️ 部分（failover/权重零依赖可做；latency/advanced 需持续指标采集；auto 需分类器不适合） | 中 | 需扩展现有轮询为策略组并持久化 |
| 请求日志详情 | 单条请求完整画像：tokens in/out、cached 占比、TTFT 与总延迟分离、缓存后成本、finish reason、fallback 步数（"2 of 3"）、自定义标签 | ✅ 适合（P0 强候选，代理层补字段零依赖可行） | 低-中 | 无 |
| Cost by origin 多维分组 | origin/model/team/user/key/metadata 一键切换维度 | ⚠️ 部分（模型/令牌/渠道三维够用） | 中 | 日志结构需支持筛选字段 |
| 延迟分布直方图（<50ms~>2s 六档） | 手写 SVG | ✅ 适合 | 低 | 无 |
| TTFT 公开排行表 | 各渠道实测延迟排行（Azure 593ms/Vertex 1.29s…） | ✅ 适合（做成"渠道健康分"表用自己实测数据） | 低 | 无 |
| Guardrails：PII 掩码 | EMAIL/CARD/PHONE → [EMAIL_1] 占位符；注入扫描；内容策略 | ⚠️ 部分（正则掩码零依赖可做；注入/内容审查需外部模型） | 中 | **日志明文存 prompt，先做日志脱敏（合规优先）** |
| Approved models 白名单 | 非白名单 403 `{"type":"policy_violation"}` | ✅ 适合（令牌级可选生效） | 低 | 无 |
| 预算体系 | 作用域×周期（日/周/月/季/终身）、红标"1 over limit · 2 near limit"、预算分配树、50/80/95% 阈值 webhook 告警 | ⚠️ 部分（每令牌日/月/终身预算+状态标签；webhook 用 node:http 直发；分配树/RBAC 不适合） | 低-中 | 无 |
| 模型目录 /models | 809 endpoints/38 providers；类型 Tab；筛选 Free/Newest/Cheapest/Largest context；卡片 $in/$out+上下文+供应商数+折扣角标 | ✅ 适合（8 平台预设升级为卡片目录） | 中 | 价格标注演示数据 |
| Sessions 会话重建 | 8 轮 3 次工具调用总成本/时长 | ⚠️ 部分（chat 可做，tool_calls 解析成本高） | 中-高 | 无 |
| 内嵌控制台演示（官网营销页） | 侧边栏四组导航 + Analytics 四卡 + 表格 | ✅ 适合（布局照搬） | 低 | 无 |

### 1.5 Eden AI（多供应商聚合，路由策略与对比最值得学）

抓取证据：edenai.co 首页、/pricing、/feature、/providers、/compare、/models、/feature/llm-router、/feature/ocr-apis、/docs（V3 文档含 routing-policies API）；app.edenai.run 为 SPA 不可静态抓。

| 模块 | 交互细节 | 适合度 | 成本 | 风险 |
|---|---|---|---|---|
| llm-router 请求级路由 | `routing:{sort:"cost"|"latency"}`+`@eu` 区域；同名模型多家供应商按价自动选；最多 7 层 fallback；`x-edenai-metadata` 响应透出 served 供应商+逐层尝试状态 | ⚠️ 部分（成本排序需静态价格表数据源） | 中 | 我们缺价格/延迟探测基础 |
| routing-policies 命名策略 | PUT /v3/manage/routing-policies/{name} 保存主链+重试+fallback 链，`model="policy/xxx"` 调用 | ✅ 适合（P0 强候选，与 Requesty 同款概念） | 中 | 需持久化策略组 |
| 服务透出响应头 | 仿 x-edenai-metadata：X-Provider-Served + 尝试历史，日志页复用展示 | ✅ 适合 | 低 <2h | 无 |
| 控制台 Playground（chat 版） | 免代码、选多个模型、同一输入、结果并排对比 | ✅ 适合（与 OpenRouter 并排同款，最高教学价值） | 中 | 多路 SSE 并发连接管理 |
| /providers 供应商卡片墙 | 分类筛选+logo+一句话定位+能力标签 | ✅ 适合（渠道页卡片化） | 低 | 无 |
| /models 模型浏览器 | 多维过滤+排序（task/price/performance/context） | ⚠️ 部分（需静态模型元数据 JSON） | 中 | 标注"以供应商为准" |
| /compare 并排对比表 | 多模型价格/速度/上下文对比 | ✅ 适合 | 低-中 | 无 |
| /pricing 透明计费 | 供应商原价+5.5% 平台费、BYOK、fallback 只计一次费、每 key 预算/护栏 | ⚠️ 部分（"fallback 只计一次"需计费逻辑改造） | 低 | 缓存用户内容有数据留存合规风险，学习站不应默认缓存 prompt |
| Batch API / MCP Server | JSONL 5000 条批处理半价 / MCP 42 工具 | ❌ 不适合（任务队列/协议层重写） | 高 | 偏离定位 |
| Organization mgmt | 每 key/成员/角色预算+模型访问控制 | ⚠️ 部分（简化为每令牌模型白名单+预算上限） | 中 | 单管理员 |

---

## 2. 汇总评估矩阵（跨站点去重后，按功能域）

> 成本口径：低 <2h ｜ 中 半天~1 天 ｜ 高 >2 天（需依赖或重构）。全部按零依赖手写口径评估。

| 功能域 | 具体模块 | 来源站点 | 适合度 | 成本 | 主要风险 |
|---|---|---|---|---|---|
| **路由策略** | 命名路由策略 `policy/xxx`：主链+重试+fallback 链持久化；failover + 权重负载均衡两种策略 | Requesty / Eden / GPTProto | ✅ 高共识 P0 | 中 | 需重构现有轮询为策略组，回归路由测试 |
| **路由策略** | 服务透出响应头 X-Provider-Served + 尝试历史 | Eden | ✅ | 低 | 无 |
| **日志与可观测** | 日志详情抽屉：TTFT/总延迟/finish_reason/fallback 步数/费用；代理层补字段 | Requesty / Vercel | ✅ P0 | 低-中 | SSE 首包计时需改造透传逻辑 |
| **日志与可观测** | 多维聚合：Model Usage 表+成本占比条形+按模型/渠道/令牌分组+筛选写 URL+CSV 导出 | Requesty / OpenRouter | ⚠️ 部分 | 中 | JSON 存储聚合慢，需后端聚合接口 |
| **日志与可观测** | 延迟分布直方图、渠道健康分/TTFT 排行表 | Requesty | ✅ | 低 | 数据量小可能无统计意义（演示 OK） |
| **模型目录** | 独立目录页：防抖搜索/筛选/排序/URL 状态/星标收藏/Free 标签 | OpenRouter / GPTProto / Eden | ✅ P0 | 中 | 元数据由渠道配置生成；价格标注演示数据 |
| **模型详情** | 头部指标条+渠道价格对比表+curl 示例+章节锚点+"试试此模型"入口 | OpenRouter / GPTProto | ✅ P0 | 中 | 无 |
| **Playground** | 多模型并排：同一 prompt 并发 2-4 路 SSE、单路取消、计费钩子、免责声明 | OpenRouter / Eden / GPTProto | ✅ P1 | 中 | 并发 DOM 复杂度；需接入计费防滥用 |
| **令牌与预算** | 令牌补额度上限+重置周期+过期时间；密钥仅显示一次；超限 429/402 结构化错误 | OpenRouter | ✅ P0 | 低-中 | 无 |
| **令牌与预算** | 每令牌日/月/终身预算+状态标签（over/near limit） | Requesty | ⚠️ 部分 | 低-中 | 与令牌额度两套限额需理清口径 |
| **令牌与预算** | Approved models 白名单（令牌级，403 policy_violation） | Requesty | ✅ | 低 | 无 |
| **计费充值** | 省钱计算器（选模型+用量→年省金额） | GPTProto | ✅ P1 | 低 | 价格数据须实时 |
| **计费充值** | 同模型跨渠道比价区（价格区间） | Eden | ✅ P1 | 低-中 | 兼作成本路由数据源 |
| **计费充值** | 充值档位选择器+赠送比例展示 | GPTProto | ⚠️ 部分 | 中 | 金额精度/防负额 |
| **计费充值** | 余额告警+阈值自动充值（模拟）+负余额 402 阻断 | OpenRouter | ✅ P2 | 低 | 无（真支付不做） |
| **计费充值** | 预算阈值 webhook 告警（node:http 直发 JSON） | Requesty | ⚠️ 部分 | 低 | 无邮件通道 |
| **合规** | PII 日志脱敏（EMAIL/卡号/手机号→占位符，落盘前处理） | Requesty | ✅ 优先做 | 低 | 掩码可能误伤正常文本 |
| **合规** | 渠道数据策略标注（零保留/安全保留/可训练，注明演示） | OpenRouter | ⚠️ 部分 | 低 | 标注不实会误导 |
| **文档与接入** | 第三方接入指南页组（Claude Code/Codex/Dify/NextChat 改 baseURL+key） | GPTProto | ✅ P1 | 低 | 内容与 endpoint 对齐 |
| **文档与接入** | 文档站：树形导航+代码 Tab 复制+参数表+TOC+llms.txt | GPTProto / OpenRouter | ⚠️ 部分 | 中 | 内容维护量大，先做 2-3 个主力模型 |
| **质感层** | 设计 token 重构（CSS 变量：背景/边框/悬停三级+阴影边框+8px 间距） | Vercel | ✅ P1 | 中 | 全站样式回归 |
| **质感层** | 状态徽章体系（8 色 × subtle，S/M/L） | Vercel | ✅ P0（顺手） | 低 | 无 |
| **质感层** | Cmd+K 命令面板（模糊搜索页面/渠道/令牌并跳转，避让中文输入法） | Vercel / OpenRouter | ✅ P1 | 中 | 无 |
| **质感层** | 骨架屏+完成 toast | Vercel | ✅ P1 | 低 | 无 |
| **质感层** | 用量配额进度条+预计费用 | Vercel / OpenRouter | ✅ P1 | 中 | 需后端聚合接口 |
| **质感层** | 新用户首任务向导（登录后自动弹"创建首令牌"） | Vercel | ✅ P2 | 中 | 无 |
| **渠道管理** | 渠道卡片化+能力标签+分类筛选 | Eden | ✅ P2 | 低 | 无 |

### 明确不适合（不做）

| 模块 | 站点 | 原因 |
|---|---|---|
| 真实支付（Stripe/AliPay） | OpenRouter / GPTProto | 收款/退款/税务合规超出学习站范围 |
| MCP Server | GPTProto | 需 npm/TS 工具链，违反零依赖约束；可先出只读 /v1/models+prices JSON 铺垫 |
| Batch API | Eden | 任务队列+文件上传，偏离中转站定位 |
| OCR/图像/视频能力 | Eden / GPTProto | 无上游支撑 |
| auto 路由分类器（LLM 读首条消息选路由） | Requesty | 需外部模型+持续成本 |
| 完整版 Explore 图表构建器 | OpenRouter | >2 天，JSON 存储聚合慢 |
| OAuth / 多租户 RBAC / 审计体系 | Vercel / Requesty | 单管理员用不上 |
| Ask AI / AI 问答助手 | Vercel | 需对话检索基建 |
| 多语言整站 i18n | GPTProto | 内容运营成本 > 技术成本 |
| 品牌资产下载/24-7 监控等营销承诺 | Vercel / GPTProto | 版权与不可兑现 |

---

## 3. 待确认的可复用清单（实施建议分三批）

### P0 核心功能包（≈1~1.5 天，全部零依赖）

1. **命名路由策略**：`model="policy/xxx"` 引用持久化策略（主链+重试+fallback 链，支持 failover 与权重负载均衡），替换硬编码轮询；服务透出 `X-Provider-Served` 响应头。
2. **请求日志详情**：代理层补字段（SSE 首包 TTFT、finish_reason、fallback 步数），日志行点击展开详情抽屉（Tabs：请求/响应/渠道元数据）。
3. **模型目录页 + 模型详情页**：落地页价格表升级为独立目录（搜索/筛选/排序/URL 状态/收藏），行点击进详情（渠道价格对比、curl 示例、试试此模型）。
4. **令牌管理增强**：额度上限+重置周期+过期时间；密钥仅显示一次；402/429 结构化错误（limit_source/剩余额度/充值引导）。
5. **统计多维聚合**：Model Usage 成本占比表 + 按模型/渠道/令牌分组 + 筛选写 URL + CSV 导出。
6. **PII 日志脱敏**：落盘前对邮箱/卡号/手机号正则掩码（合规优先）。

### P1 体验包（≈2~3 天）

7. **多模型并排 Playground**：同一 prompt 并发 2-4 模型 SSE 对比、单路取消、接入计费、免责声明。
8. **省钱计算器 + 跨渠道比价**：选模型+月用量 → 年省金额；同模型 N 渠道价格区间（兼作成本路由数据源）。
9. **第三方接入指南页组**：Claude Code / Codex / Dify / NextChat / Chatbox 分步接入页。
10. **设计质感包**：设计 token 重构（CSS 变量统一两页）+ 状态徽章体系 + 骨架屏/完成 toast + Cmd+K 命令面板 + 用量进度条。

### P2 锦上添花（有时间再做）

11. 充值档位选择器+赠送比例、阈值自动充值模拟、负余额 402 阻断。
12. 渠道卡片化+能力标签；渠道健康分表（实测平均延迟/成功率）；每令牌预算标签与 Approved models 白名单；预算 webhook 告警。
13. 文档站（树形导航+代码 Tab+llms.txt）与"创建首令牌"新用户向导。

---

*证据等级说明：gptproto.com 主站（403 地区封锁）与 openrouter.ai 登录后页面（/activity /credits /keys）的 UI 细节由官方文档与公开资料佐证，非直接截图；如实施前需要像素级还原，可后续人工登录复核。*
