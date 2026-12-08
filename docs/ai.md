# AI 语义审核设计与调优说明

## 为什么需要 AI 语义审核

靠纯关键词和正则永远无法彻底分清以下几种情况：

- **资讯与讨论帖**：标题带有「免费」「API」「云」等关键词，但实际是行业新闻或吐槽；
- **求助与交易帖**：「求推荐免费图床」「谁有优惠券」「溢价出闲置服务器」；
- **更新补丁帖**：「某付费游戏免费更新新地图」（本体仍需购买，非免费领本体）；
- **真实白嫖与攻略**：例如「Epic 本周限免」「OpenRouter 新增 :free 模型」「白嫖了台 4核8G 天翼云电脑并附上实操步骤」。

因此系统设计为 **「规则初筛 → AI 语义审核 → 获取方式分级」** 三层协同管道。

## 网页热配置（推荐）

无需在 `.env` 里改配置重启容器，进入 Web 管理区 **「AI 引擎」** 页即可在线配置并立即生效：

- **模型连接**：填写任意 OpenAI 兼容端点（如 `https://api.openai.com/v1`、DeepSeek、OneAPI/NewAPI 等）、模型名与 API Key，并支持保存前先测试草稿连通性；
- **规则初筛与送审范围**：
  - 可独立开关「入口噪音预拦截」与自定义拦截词（与「订阅与屏蔽」合并为统一规则），先挡掉明显求助/拼车/二手帖，节省 Token；
  - 支持「纯白嫖专源免送 AI 直通」（Epic / Steam / GamerPower / CheapShark / ITAD / SharewareOnSale 等源经 `enforceFreebieEvidence` 复核后直接标真福利）；
  - 支持「AI 语义去重（自动）」与对比窗口小时数（6–168h），在入库审核后与推送前对跨源同事件做聚类合并；
  - 支持指定「全部启用源 / 排除指定源 / 仅审指定源」；
- **审核补充规则与偏好学习**：
  - 通过 `extraPrompt` 追加个人过滤偏好（保留内置 JSON 结构化输出口径）；
  - 支持从「我的收藏（正样本）」与「已关闭/忽略（负样本）」自动采样，让 AI 越用越懂你的口味；
- **历史库补审与零 Token 重整**：调整规则或提示词后可一键选择 `pending`（仅未审）、`recent`（最近条目重审）或 `rejected`（复核误杀条目），也可直接点击 **「重整分类 (0 Token)」** 零成本重跑规则与证据校验。

## 协议类型：Chat Completions、Responses 与 Anthropic Messages

内置三套协议。审核、语义去重与连通测试共用 `src/server/enrich/ai-client.ts`，不会出现「审核能用、测试报错」的错位；模型探测是另一个出站出口（`src/server/enrich/model-catalog.ts`，带自己的地址校验）：

- **默认（Chat Completions）**：`POST {baseUrl}/chat/completions`，携带 `temperature: 0`，兼容绝大多数中转站。
- **Responses**：`POST {baseUrl}/responses`，`instructions` 传系统提示词、`input` 传批量 JSON；不传 `temperature`（给不支持采样参数的模型留活路），只取 `output[].content[]` 里 `type=output_text` 的文本，跳过推理与工具输出；`status` 不是 `completed` 直接判失败，不会把半截结果当审核结论。
- **Anthropic Messages**：`POST {baseUrl}/v1/messages`，系统提示词走顶层 `system`（不是 `messages` 里的角色），`max_tokens` 按模型档案里的「最大输出」填、缺省 4096；鉴权同时发 `x-api-key` 与 `Authorization: Bearer`（官方主推后者，中转站多数只认前者），并带 `anthropic-version`。只取 `content[]` 里 `type=text` 的块，跳过 thinking、redacted_thinking 与工具调用；`stop_reason` 为 `max_tokens`、`refusal`、`model_context_window_exceeded` 时直接判失败。基础地址带不带 `/v1` 都可以，服务端会归一。

配置方式二选一：网页「AI 引擎 → 协议类型」下拉（热生效），或首次部署时用 `AI_PROTOCOL` 初始化（`response` / `anthropic`）。**基础地址只填到 `/v1`**，不要自己拼 `/chat/completions`、`/responses` 或 `/messages`。

## 模型档案与「获取可用模型」

「模型名」右侧的 **获取可用模型** 会拿表单当前的基础地址、协议与密钥去问端点的列表接口，回复里的容量与能力直接填进模型档案；列表读不出来时手填模型名即可，功能完全等价：

| 协议 | 列表接口 | 鉴权 |
| --- | --- | --- |
| Chat Completions / Responses | `GET {baseUrl}/models` | `Authorization: Bearer` |
| Anthropic Messages | `GET {baseUrl 去尾斜杠后补 /v1}/models` | `x-api-key` + `Authorization: Bearer` + `anthropic-version` |

Anthropic 协议的列表接口若返回 404（DeepSeek 这类兼容层只在服务根暴露 `/models`），会自动回落到 `{服务根}/models` 再试一次；回落地址同样先过一遍地址校验，请求头与主请求一致（`x-api-key` + `Authorization` + `anthropic-version`）。探测会一并读取端点自报的能力：`input_modalities` / `capabilities.image_input`（视觉）与 `effort.supported_levels`（思考档位），所以点选模型后这些字段通常不用再手填。列表条数封顶 500 条，且在读取循环里就停下，不会先把几万条展开再截断。

**探测与连通测试**的安全口径（与 `webhook` 出站一致；审核/去重请求走的是**已保存**的端点，不在这一层重复校验——它是管理员自己配置的出站目标，和 `webhook` 地址同级）：

- **不跟随重定向**：跨域跳转会把 `x-api-key` 一起带到第三方，遇到 3xx 直接报错，让你填最终地址；
- **默认禁止本机/内网/保留地址**：域名会解析一次再判，自建站需要打内网时设 `WEBHOOK_ALLOW_PRIVATE=1`；
- **解析与连接用同一个 IP**：校验拿到的地址会钉进 socket 的 `lookup`，不做「校验时解析一次、连接时再解析一次」，因此 DNS rebinding 也绕不过去（与 `webhook` 的钉地址手法一致）；
- **已保存的密钥只在主机相同时才带上**：换一个 `baseUrl` 做探测或连通测试，都不会把库里的 Key 连带发出去。

> 审核与语义去重用的是**已保存**的 baseUrl 与密钥，属于管理员显式配置的出站目标（同 `webhook`），不在这套「可随意填地址的探测接口」校验范围内。所以自建站请务必设置 `ADMIN_TOKEN`：没有它时管理接口对所有人开放，任何访客都能改 `baseUrl` 并触发审核请求。

档案字段与用途：

| 字段 | 用途 |
| --- | --- |
| 上下文窗口 | 界面展示；不参与请求 |
| 最大输出 token 数 | Anthropic 的 `max_tokens`（必填，缺省 4096）；Responses 的 `max_output_tokens` 与 Chat Completions 的 `max_tokens` **只在你填了值时才传**——这两套协议都不要求该字段，无条件发会让拒收 `max_tokens` 的模型（o 系列/gpt-5）或未实现它的网关出错 |
| 输入类型（文本 / 图片） | 标注模型能力；审核只发文本 |
| 思考强度 | 声明的档位逐个映射到各协议的线上写法 |
| Anthropic 思考配置代际 | 只在 Anthropic 协议下出现，决定 `thinking` 发哪种形状 |

不选档位（「按端点默认」）时请求不带任何思考参数，由端点决定模型是否思考；所选档位若不在档案里，同样不发。`off` 在 Responses 上发 `reasoning: {effort: "none"}`，Chat Completions 没有通用的关闭写法因此不发。容量字段接受 `256K` / `1M` 这类十进制简写。

Anthropic 的 `thinking` 在不同代模型上要求不同，发错一代就是 400，所以档案里单独声明：

| 代际 | 请求形状 | 适用 |
| --- | --- | --- |
| `adaptive` | `thinking: {type:"adaptive"}` + `output_config: {effort}` | Claude 4.6+ / 5.x，力度走 `output_config.effort` |
| `budget` | `thinking: {type:"enabled", budget_tokens}` | Claude 4.5 系列；档位值填数字则用它，填非数字（如 `high`）按 `max_tokens` 折半，结果夹在 `[1024, max_tokens-1]`；`max_tokens` ≤ 1024 时两者无法同时满足，此时不发 thinking |
| `none`（默认） | 不发 `thinking` | 5.5+ 关闭思考的唯一写法，也是什么都不确定时的安全选择 |

`off` 档位在 `adaptive`/`budget` 上发 `thinking: {type:"disabled"}`；在 `none` 上靠省略字段关闭。`thinking` 对象本身没有 `effort` 字段，档位名塞进去会被当作未知字段拒收。

档位行留空会被 `normalizeModelProfile` 直接丢弃（`off` 除外），所以「留空」等于该档位不存在、完全不发 thinking，而不是按 `max_tokens` 折半。

## 云端提示词（可选）

审核口径可以放在仓库外，改完不用发版：

```bash
PROMPT_URL=https://raw.githubusercontent.com/<you>/<repo>/main/system.md
PROMPT_EXTRA_URL=https://raw.githubusercontent.com/<you>/<repo>/main/extra.md
PROMPT_SYNC_MINUTES=10   # 0 = 只在启动时同步一次
```

- 启动时同步一次，之后按 `PROMPT_SYNC_MINUTES` 轮询，请求带 `If-None-Match`，`304` 不写库
- 拉取失败、内容为空、超过 20000 字或非 `https` 时**保留上一版**，只记录 `lastError`
- 状态与手动触发：`GET /api/ai/prompt-sync` 看状态，`POST /api/ai/prompt-sync` 立即同步（均需 `ADMIN_TOKEN`）
- 自定义 `systemPrompt` 时，服务端仍会自动补上分类清单（`category` 取值与细类说明来自 `src/shared/taxonomy.ts`），提示词里不用重复写

## 提示词只做语义，硬事实由证据规则兜底

提示词管「有没有可领的对象、是不是新闻体裁、该进哪个分类」这类语义判断；形态 `kind` 出来后还会被 `src/server/enrich/index.ts` 的证据规则二次校验：仓库 URL、价格、兑换码、`（已无）/已领完`、`.ics 订阅/资源合集` 这类硬事实不会被提示词推翻。调完提示词发现个别条目仍错，改的是规则而不是提示词。

## 返回契约

AI 输出严格 JSON 数组，每条包含：

```json
{
  "index": 0,
  "keep": true,
  "kind": "freebie",
  "category": "cloud",
  "obtain": "conditional",
  "quality": 4,
  "reason": "天翼云电脑 4核8G 免费领，附教程"
}
```

- `kind` 五类有效形态：`freebie`（白嫖福利）、`deal`（特价好价/拼车/二手）、`opensource`（开源项目）、`news`（重要新闻）、`info`（行业资讯），以及拦截形态 `noise`；
- `obtain` 六级获取方式：`free`（直接白嫖）、`conditional`（需注册/实名/签到/填表）、`lottery`（抽奖）、`trial`（短期试用）、`promo`（推广引流）、`paid`（需付费）；
- `quality`（1–5 分）会自动参与最终综合评分校准；
- 返回结果还会经过 `enforceFreebieEvidence` 证据校验与来源固定分类收口，且不会覆盖管理员的单条人工纠正。详见 [分类设置与人工纠正](classification.md)。

## 云端提示词

审核口径可以放在仓库外，改完不用发版：

```bash
PROMPT_URL=https://raw.githubusercontent.com/ZiChuanLan/radar-prompts/main/system.md
PROMPT_EXTRA_URL=https://raw.githubusercontent.com/ZiChuanLan/radar-prompts/main/extra.md
PROMPT_SYNC_MINUTES=10   # 0 = 只在启动时同步一次
```

- 启动时同步一次，之后按 `PROMPT_SYNC_MINUTES` 轮询，请求带 `If-None-Match`，304 不写库
- 拉取失败、内容为空、超过 20000 字或非 https 时**保留上一版**，只记录 `lastError`
- 状态与手动触发：`GET /api/ai/prompt-sync` 看状态，`POST /api/ai/prompt-sync` 立即同步（均需 ADMIN_TOKEN）
- 自定义 `systemPrompt` 时，服务端仍会自动补上分类清单（`category` 取值与细类说明来自 `src/shared/taxonomy.ts`），所以提示词里不用重复写
- 提示词只负责语义判断；形态 `kind` 还会被证据规则二次校验（`src/server/enrich/classify.ts`），仓库 URL、价格、兑换码这类硬事实不会被提示词推翻
