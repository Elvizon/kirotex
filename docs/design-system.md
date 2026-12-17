# 界面设计系统：requesty.ai 扫描 → Apple / Vercel 浅色风格

> 目标：提取 [requesty.ai](https://www.requesty.ai/) 的字体、间距、圆角、动效与图像设计，
> 转换为 **Apple / Vercel 风格（浅色背景 + 深色字体）**，应用到本站全部页面（`/`、`/models`、`/console`）。
> 扫描时间：2026-12；方式：Next.js 页面 HTML + 3 个 CSS chunk 解析 + 无头 Chrome（CDP）实测排版尺寸。

## 一、requesty.ai 设计 token 提取

### 1. 字体
| 项 | 提取值 |
|---|---|
| 字体家族 | **Geist**（正文/标题）、**Geist Mono**（等宽）、**Sora**（品牌字标）；回退 `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, …` |
| 正文字号/行高 | 16px / 24px |
| H1 | 48px / 48px，字重 700，`letter-spacing: -1.2px`（-0.025em） |
| 区块 H2 | 30px / 37.5px，字重 700，`letter-spacing: -0.75px` |
| 次级 H2 / 卡片标题 | 24px / 32px，字重 700，`-0.6px` |
| 小标签（eyebrow） | 14px，字重 700 |
| 按钮文字 | 小号 13px / 500；大号 14px / 600 |

### 2. 间距与布局
| 项 | 提取值 |
|---|---|
| 内容容器最大宽度 | 1280px（左右 24px gutter） |
| 导航高度 | 56px |
| Hero 区块 | 上 112px / 下 48px 留白；1440px 视口下 Hero 总高 746px |
| 常规区块 | 上下各 80px / 64px |
| 按钮内边距 | 小 6px×16px；大 12px×24px |
| Logo 墙 | 高 24px，图项 75×24（比例 **3.125**），水平间距约 44px |
| 网格间距 | 8 / 12 / 16 / 24 / 32 / 48px |

### 3. 圆角
| 项 | 提取值 |
|---|---|
| 基准变量 | `--radius: 0.5rem`（**8px**） |
| 按钮 | 8px（小）/ 12px（大） |
| 卡片 | `rounded-xl` 12px、`rounded-2xl` 16px；另有 4px、24px、28px 与全圆（999px） |
| 图标容器/小标签 | 6–8px；徽章胶囊 999px |

### 4. 颜色（原为深色主题，HSL 变量）
```css
--background: 222 47% 11%;      /* 深藏青 #0F1729 */
--foreground: 210 40% 98%;      /* 近白 */
--card: 222 47% 11%;
--primary: 210 100% 65%;        /* 天蓝 */
--border: 217.2 32.6% 17.5%;
--muted: 217.2 32.6% 17.5%;
--muted-foreground: 215 20.2% 75.1%;
--radius: .5rem;
```
原站主按钮为白底黑字（深色主题中的高对比），产品 Mockup 底色 `#080D18`、1px `rgba(255,255,255,.08)` 边框。

### 5. 动效
| 名称 | 时长 / 缓动 |
|---|---|
| fade-in | .4s ease-out |
| slide-in / slide-in-stagger | .4s / .5s ease-out（交错） |
| cascade-in | .5s ease-out |
| bar-grow / bar-width | .6s / .7s ease-out |
| reveal-up / reveal-scale / stat-count | 滚动入场与数字滚动 |
| shimmer | 骨架屏扫光 |
| ping | 1s `cubic-bezier(0,0,.2,1)` 无限 |
| pulse | 2s `cubic-bezier(.4,0,.6,1)` 无限 |
| logo-scroll | **30s linear infinite**（无缝循环） |
| 通用过渡 | `transition: all .2s ease-in-out` |

### 6. 图像设计（严格对应比例）
| 图像 | 原站规格 | 比例 | 本站浅色重绘 |
|---|---|---|---|
| Hero 产品仪表盘 Mockup | 1198×614，圆角 12px，边框 1px，`#080D18` 底 | **1.95** | `.mock-hero`（`aspect-ratio: 1198/614`）：浏览器地址栏 + 侧栏（运营/工具/系统）+ 4 统计卡 + 折线图 + 模型占比条 + 最近请求 + 浮动“渠道健康”提示 |
| 功能区块视觉卡 | 568×345，圆角 16px | **1.65** | `.visual-card`：代码窗口（接入示例）与路由失败切换流（failover）两张 |
| 功能区块竖版视觉卡 | 568×590（原规格），圆角 16px | **自适应** | `.visual-card.tall`：用量看板（占比条 + 2×2 统计 + 请求日志），高度由内容决定以去除底部大片留白 |
| Logo 墙图项 | 显示高 24px、75×24 宽高比、灰度反色、opacity .7→1、30s 滚动 | **3.125** | `.logo-item`（高 24px、min-width 75px、opacity .65→1、30s 无缝滚动、两端渐隐遮罩） |
| 图标 | lucide 线性图标 24×24 | — | 全站沿用 lucide 风格内联 SVG（1.8–2px 描边） |
| 图表 | 内联 SVG：折线/柱状/环形 | — | Hero 折线图（渐变面积 + 延迟描边动画）、占比条（宽度生长）；控制台概览采用 16:9 Analytics 卡片（Canvas 柱状/面积/堆叠图，调色板同步换新） |

## 二、转换为 Apple / Vercel 风格（浅色）

### 1. 色板对照
| 语义 | 原站（深色） | 本站（Apple / Vercel 浅色） |
|---|---|---|
| 主背景 | `hsl(222 47% 11%)` | `#ffffff`，次级 `#fafafa` / `#f5f5f7`（Apple 灰） |
| 主文字 | 近白 | `#0a0a0a`（Vercel 黑），次级 `#3f3f46` / `#71717a` / `#a1a1aa` |
| 边框 | 白 6–8% 透明 | `#e7e7ea`，强边框 `#d4d4d8` |
| 品牌/强调 | `hsl(210 100% 65%)` | **Apple 蓝 `#0071e3`**（悬停 `#0077ed`，浅底 `rgba(0,113,227,.08)`） |
| 主按钮 | 白底黑字（深色） | 黑底白字（Vercel 式 `#0a0a0a`）；控制台操作按钮用 Apple 蓝 |
| 成功/警告/危险 | 绿/琥珀/红 | `#16a34a` / `#b45309` / `#dc2626`（配柔和底色） |
| 阴影 | 基本无 | 多层柔和阴影：`0 1px 2px` + `0 8–24px` 低透明度 |

### 2. 字体与排版
- 保留 **Geist / Geist Mono**（4 个 woff2）+ **Sora**（品牌字标，2 个 woff2），均下载到 `public/fonts/` 并本地自托管；中文回退 `PingFang SC / Hiragino Sans GB / Microsoft YaHei`。
- 品牌字标使用 `.brand-word`（Sora），其中 `AI` 两字母在字标中使用主题品牌蓝；页脚说明文字中的品牌名保持正文默认色。
- H1：`clamp(36px, 5.4vw, 64px)`、字重 700、`letter-spacing -0.035em`、行高 1.06（对应原站 48px/700/-1.2px，放大到 Apple 首页尺度）。
- 区块 H2：`clamp(26px, 3.2vw, 38px)`；正文 16/1.6；小字 12.5–13.5px。
- 顶部导航 56px 毛玻璃（`backdrop-filter: blur(16px)`、背景 80% 白）；全站 `container` 1280px。

### 3. 圆角 / 间距 / 阴影
- 基准圆角 8px（同原站 `--radius`）；小按钮 8px、默认按钮 10px、大按钮 12px；卡片 14–16px；大 CTA 22px；徽章全圆。
- 区块上下留白 88px（移动端 56px）；Hero 上 104 / 下 56；卡片内边距 16–24px。
- 新增 Apple/Vercel 式细节：1px 细边框 + 低透明度多层阴影；Vercel 式点阵/网格背景（Hero 底部径向遮罩）；Apple 式居中大标题 + 蓝色到紫色渐变强调词（`.grad`）。

### 4. 动效落地（`public/app.css`）
`fade-in`、`slide-up`、`slide-in`、`reveal-up`、`reveal-scale`、`bar-grow`、`bar-width`、`draw-line`、`shimmer`、`ping`、`pulse-soft`、`logo-scroll 30s linear infinite`；滚动入场统一用 `IntersectionObserver` 加 `.in`；`prefers-reduced-motion` 全量降级（动画/过渡近乎关闭、Logo 墙停止）。

## 三、应用范围

| 页面 | 文件 | 说明 |
|---|---|---|
| 首页 `/` | `public/home.html` | 居中 Hero → 1.95 比例产品 Mockup → Logo 墙 → 4 项品牌指标（官方渠道 / 可用模型 / 请求成功率 / 必需月费）→ 3 个左右交替特性区（1.65/1.65/内容自适应视觉）→ 8 项能力卡 → 实时模型价格表 → 省钱计算器 → 三步接入 → 浅色渐变 CTA → 浅色页脚 |
| 模型目录 `/models` | `public/models.html` | 同款导航/Hero、胶囊搜索栏、排序/收藏筛选、卡片表格、右侧抽屉（价格 + 渠道 + curl 示例） |
| 控制台 `/console` | `public/index.html` + `public/console.css` | 登录页（浅色渐变 + 点阵 + 白卡片）、白色侧栏 + 浅灰主区、苹果蓝主按钮、柔和卡片与表格、Playground / Cmd+K / 弹窗 / Toast / 骨架屏全部换新；Canvas 图表调色板同步更新 |
| 样式入口 | `public/app.css`、`public/console.css` | 设计令牌、组件、Mockup、动效；旧内联样式已移除（保留“骨架屏”字样供测试） |

服务端：`server.js` 新增 `/app.css`、`/console.css`、`/fonts/*` 静态路由；页面与静态文件按需读取（改前端无需重启）。

## 四、验证

- `node test/smoke-test.mjs`：**64/64 通过**（后端行为不变）。
- `node tools/ui-check.mjs`（CDP 无头 Chrome，1440×900）：**19/19 通过** ——
  Geist 字体加载、浅色主题（白底 `#0a0a0a` 文字）、H1 700 字重与负字距、导航 56px、
Hero Mockup 比例 1.95、视觉卡比例 1.65、用量看板按内容自适应高度、Logo 墙 30s/24px/循环两组、
  价格表渠道列、省钱计算器计算与联动、模型目录与抽屉、控制台登录/概览/12 页切换/Cmd+K、页面零 JS 异常。
- 截图存档：`screenshots/light-design/`（01-home-hero ~ 08-console-cmdk）。
