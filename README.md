# dsh-soul-mind · 灵魂系统（DSH 插件源码仓库）

人格 + 记忆 + 情绪 + 认知层一体的自包含 DSH Host 插件源码。**装上即用**；想让它读懂你、自动抽记忆和情绪，只需再配一个小模型（任意 OpenAI 兼容接口）。

> 本仓库是插件源码仓库（仓库根就是插件包根：`package.json`、`index.js`、`cordis.patch.yml` 都在根目录），可以直接被 DSH 的「添加插件」按 Git 地址拉取安装。
> 仓库内**不含任何个人记忆数据、API Key、历史人格备份或运行状态**：`soul.db` 首次启动自动新建，人格由 `runtime/soul/kernel.md` + `traits.json` 现场编译。

## 界面截图

本地控制台（默认 http://127.0.0.1:4318）实拍原图，按页签顺序排列：总览在最前，其后依次是小模型、人格内核、记忆库、情景时间线、检索与抽取、情绪与代谢。

| 截图 | 说明 |
|---|---|
| ![总览](docs/screenshots/console-01-overview.png) | **01 总览**：记忆总数 / 情景轮次 / 内核与倾向 / 今日待复习，记忆类型分布，一键刷新活页并重编译 |
| ![小模型](docs/screenshots/console-02-llm.png) | **02 小模型**：可视化填写接口地址、模型名、API Key（只回显掩码），测试连接并保存，保存即生效 |
| ![人格内核](docs/screenshots/console-03-kernel-identity.png) | **03 人格内核**：整篇人格内核（原六篇已合成一篇）在一个文本框里直接编辑，保存后自动编译进 persona.md，旧版自动备份 |
| ![记忆库 · 类型筛选](docs/screenshots/console-06-memory-types.png) | **06 记忆库 · 按类型筛选**：身份 / 偏好 / 规矩 / 领悟 / 事实 / 关系 / 技能 / 决定 / 意向 / 事件 / 杂记 |
| ![记忆库 · 状态筛选](docs/screenshots/console-07-memory-status.png) | **07 记忆库 · 按状态筛选**：活跃 / 归档 / 被取代 / 全部状态，记忆可编辑、置顶、归档、复习、关联、删除 |
| ![情景时间线](docs/screenshots/console-08-episodes.png) | **08 情景时间线**：原始对话轮次可搜索、点卡片展开 |
| ![检索与抽取](docs/screenshots/console-09-search.png) | **09 检索与抽取**：混合检索测试（语义向量 + 关键词 FTS + 图扩展），以及抽取预览（只看会抽成什么，不写入） |
| ![情绪与代谢](docs/screenshots/console-10-mood.png) | **10 情绪与代谢**：当前情绪、手动设置此刻情绪、记忆代谢（衰减 / 归档 / 合并 / 生成复习清单）与情绪历史 |

## 安装（三种方式）

### 方式 A：DSH「插件 → 添加插件」填 Git 地址（推荐）

在 DSH 的 插件 → 添加插件 里填：

```
https://github.com/cxy117067/dsh-soul-mind
```

或 `github:cxy117067/dsh-soul-mind`、`git+https://github.com/cxy117067/dsh-soul-mind.git`。需要锁定版本可加 `#<commit>`。

DSH 插件管理器会：`git ls-remote` 探活 → `pnpm add <git地址>`（从 GitHub 拉源码到 profile 的 node_modules）→ 校验 `dsh.bundle.patch` → 载入 `cordis.patch.yml` 插入 `soul-mind` 插件行。

- 仓库是公开的，pnpm 不需要任何凭据即可克隆。
- 首次启动会把 `runtime/soul` 释放到 `<DSH_HOME>/plugins-data/soul-mind/soul`，并在那里生成新的空白记忆库与人格。
- 装好后重启 DSH 或重载 profile 生效。

#### 关于依赖与模型（1.1.1 起的重要变化）

**仓库不再携带 `node_modules` 与模型权重**（旧版 139 MB / 1753 个文件，是「按 Git 地址装不上」的根本原因：clone 超时、平台二进制错配）。现在仓库约 **2 MB**，依赖在安装时补齐：

- `postinstall` 会跑 `scripts/install-deps.mjs`：装 `@huggingface/transformers`（含本平台 onnxruntime native），再从 HF 镜像拉 bge-small-zh-v1.5 量化模型（约 23 MB）。全程约 45 秒。
- **装不上的兜底**：如果网络拉不动，插件仍会正常启动，只是向量检索降级成「关键词 + 记忆图」——功能不缺，只是语义近邻差一点。事后补：

  ```bash
  cd <插件代码目录>   # 例如 <DSH_HOME>/plugins/dsh-soul-mind
  node scripts/install-deps.mjs          # 补齐依赖 + 模型
  node scripts/install-deps.mjs --check  # 只查现状，退出码 0=齐 1=缺
  ```

- **国内网络可调镜像**：

  | 环境变量 | 默认 | 用途 |
  |---|---|---|
  | `SOUL_NPM_REGISTRY` | `https://registry.npmmirror.com` | npm 源 |
  | `SOUL_HF_ENDPOINT` | `https://hf-mirror.com` | 模型下载源 |
  | `SOUL_SKIP_DEPS=1` | — | 完全跳过依赖补齐 |
  | `SOUL_SKIP_MODEL=1` | — | 只装依赖，模型留到首次使用时再下 |

- **离线部署**：先在有网机器上跑一次 `node scripts/install-deps.mjs`，再把整个 `runtime/soul/mind/node_modules` 和 `models` 目录一起拷过去即可。

### 方式 B：本地目录安装

`git clone` 本仓库到任意目录 → DSH 插件页 → 添加插件 → 选这个目录（本地路径安装）。

### 方式 C：手动

把仓库加进 profile 的 `dependencies`（`link:` 或 Git 地址）与 `bundles`，重启 DSH。

## 装上之后会发生什么

1. **首次启动自动部署**：把仓库内 `runtime/soul` 复制到数据目录（默认 `<DSH_HOME>/plugins-data/soul-mind/soul`）。之后记忆、人格、情绪都写在那里，升级插件不丢。
2. **人格注入**：把 `dataDir/shared-fish/persona.md`（整篇人格内核 + 生长倾向 + 「此刻的心智」活页）注册成 system prompt 段（order 101），**每轮现渲染**——心情、最近新记住的、长期模式、该复习的都会自己更新。**人格由本插件自己注入**：`registerPrompt: true`（默认）始终注册；只有显式写 `registerPrompt: false` 才不注册。
3. **自动同步**：每 `tickMs`（默认 10 分钟）跑一轮，全部本地子进程，不需要计划任务：
   ingest（扫 DSH 会话 → 抽记忆/情绪）→ tick（衰减/间隔复习）→ maintenance（自愈/checkpoint/VACUUM）→ work ingest（工作/编码记忆 + diff 链）→ evolve（语义 schema 归纳 + 反思 + 意向过期降级）→ live（重写活页并编译进人格）。
4. **本地控制台**：默认 http://127.0.0.1:4318（`studioPort` 可改）。八页签：总览 / 内核 / 倾向 / 记忆 / 情景 / 检索 / 情绪 / 小模型；人格内核整篇编辑（一个文本框，保存前自动备份旧稿并编译），改 traits 有上限校验；「小模型」页签可直接填接口地址、模型名、API Key 并测试连接，保存即写进配置文件、立即生效。
5. **小模型**：在控制台「小模型」页签（或插件配置 `llmUrl` + `llmModel`）填好接口地址与模型名就启用——预筛命中才调、一次批量最多 6 轮、`max_tokens` 限流、429 退避重试、账本 `cli.mjs usage` 可查。没填也能跑：抽取退回本地规则，向量用包内自带的 bge-small-zh（完全离线）。

## 配置小模型（唯一需要手动配的东西）

**推荐：在控制台里填。** 打开 http://127.0.0.1:4318 → 「小模型」页签 → 填接口地址（OpenAI 兼容，填到 `/v1` 会自动补 `/chat/completions`）、模型名、API Key（可空）→ 「测试连接」→ 「保存配置」。保存会直接写进 `<数据目录>/soul/mind/llm.config.json`，后台抽取每次调用都重新读这份文件，所以不用重启、立即生效；Key 只存在本机配置文件里，页面只回显掩码。

保存过一次后由控制台接管：插件配置里的 `llmUrl/llmModel/llmKey/llmTimeoutMs` 只在控制台从未保存过时作为初始值写入，之后插件重启/升级都不会再覆盖控制台保存的值（想恢复由插件配置管理，删掉 `llm.config.json` 里的 `updatedAt` 字段即可）。

也可以在插件配置（`cordis.patch.yml`）里填，作为初始值：

| 字段 | 说明 | 例子 |
|---|---|---|
| llmUrl | OpenAI 兼容 `/chat/completions` 完整地址 | `https://你的服务/v1/chat/completions` |
| llmModel | 模型名 | 你的模型名 |
| llmKey | API Key（可空） | `sk-...` |
| llmTimeoutMs | 单次超时，默认 45000 | |

也可以直接编辑 `<数据目录>/soul/mind/llm.config.json`：`{"url":"...","model":"...","key":"...","timeoutMs":45000}`。

**优先级：配置文件（控制台保存的那份）＞ 环境变量 `SOUL_LLM_URL / SOUL_LLM_MODEL / SOUL_LLM_KEY / SOUL_LLM_TIMEOUT_MS` ＞ 默认值。** 以「字段有没有写在配置文件里」为准：配置文件里写了的字段（包括控制台里刻意清空的空串——清空即关闭）就是最终值，环境变量只在配置文件根本没写该字段时兜底；都没有就退回本地规则。

自检：`node <数据目录>/soul/mind/llm-extract.mjs "以后回答先给结论再解释"`，能吐出 candidates 即通。

## 插件配置项（cordis.patch.yml，全部有默认值）

| 字段 | 默认 | 说明 |
|---|---|---|
| dataDir | `<DSH_HOME>/plugins-data/soul-mind` | 数据目录（`soul/` 与 `shared-fish/` 都在这） |
| tickMs | 600000 | 自动同步间隔（最小 15000） |
| bootDelayMs | 4000 | 启动后首轮同步延迟 |
| registerPrompt | true | true / 不填：由本插件自己注入人格；false：不注册 |
| sectionOrder | 101 | 人格段顺序号 |
| studio / studioPort | true / 4318 | 本地控制台开关与端口 |
| sessionsDir | `<DSH_HOME>/sessions` | 会话日志目录 |
| allWorkspaces | false | true 时连 QQ/桌宠会话也收进记忆 |
| fresh | false | true 时首次部署不带任何预置记忆库，从空白灵魂开始（内核与 traits 保留）；本仓库本来就不带记忆库，两种都从空白开始 |
| nodePath | 自动 | 指定 node 可执行文件；默认 DSH 运行时自带 node → 当前进程 |

## 更新 / 重装不丢数据

- **代码与数据是分开的**：插件代码在 `<DSH_HOME>/plugins/dsh-soul-mind`（或 pnpm 的 `.pnpm` 目录），你的记忆库、情绪、配置、人格全部在数据目录 `<DSH_HOME>/plugins-data/soul-mind`（与插件代码目录无关）。升级、重装、卸载再装插件，数据目录都不会被删。
- **首次部署才复制灵魂**：只有数据目录不存在时才会把包内 `runtime/soul` 复制进去；已存在时不会重新复制，也不会清空任何东西。
- **已有数据目录时自动同步新版运行代码**：启动时把包内新版 `mind/*.mjs`、`compile.mjs`、`studio/server.mjs`、`studio/public/index.html` 里与数据目录不一致的文件写进数据目录（记忆库、状态、配置、活页不动），版本戳存在数据目录 `soul/.bundle-code`。
- **人格源文件跟随新版、但尊重你的手改**：`traits.json` 与 `kernel.md` 若自上次部署以来没被你改过，就跟随新版更新；被你改过的保留你的版本（在控制台里改内核/traits 或直接改文件都算）。
- **老格式数据目录自动合并**：数据目录里还是旧版 `soul/kernel/` 分篇、没有 `kernel.md` 时，启动同步会把这六篇按序号合并成 `soul/kernel.md`（原 `soul/kernel/` 目录留档不删）。手改过的内容原样带进合并结果。
- **老用户直接从旧公开版升级也跟得上**：旧公开版释放的数据目录没有版本戳。包内 `runtime/soul/asset-history.json` 记着历次公开发布时 `traits.json` 与人格内核（旧版 `kernel/*.md`、新版 `kernel.md`）的默认哈希（sha256 前 16 位）；数据目录里的文件哈希命中历史默认值 = 原厂没改过 → 跟随新版，不命中 = 你手改过 → 保留。版本戳记的默认值、历史默认表两路任一命中即视为没改过；两路都不命中才保留。过渡版写错的版本戳也按历史默认表纠正。
- **同步出错不会静默**：读写某个文件失败时，其余文件照常处理，错误写进插件日志（`[soul-mind] data dir ... 同步新版运行代码出错...` 与 `soul-mind.log`），数据不动、照常启动。
- **永远不碰的文件**：`soul/mind/soul.db`（及其 WAL/SHM）、`live.md`、`llm.config.json`、`ingest-state.json`、`work-state.json`、`backfill-state.json`、`due.json`、`llm-usage.jsonl`、`shared-fish/persona.md`。
- `fresh: true` 只在**首次部署**（数据目录还不存在）时生效，不会清空已有数据。
- 自检：`node test/upgrade.test.mjs`（模拟「已有个人数据 → 换新版插件 → 再启动」，断言数据/配置/手改内核不丢、新版代码生效、重复启动幂等；另含「没有版本戳的老用户连续升两版」「过渡版写错版本戳」两个场景）。
- **发版维护**：新版若改动了 `traits.json` 或 `kernel.md` 的默认内容，发版前把上一版的默认哈希追加进 `runtime/soul/asset-history.json` 的 `releases`，否则没版本戳的老用户会被当成「手改过」而保留旧默认。

## 数据与隐私

- 所有数据都在本机数据目录：`soul/mind/soul.db`（SQLite，单文件）、`shared-fish/persona.md`、`soul/mind/live.md` 等。仓库里**没有**任何个人数据。
- 仓库内**不带**任何 API Key；运行时 `redact()` 会把令牌/密钥在写入记忆、情景、工作记忆、diff 链前打码。
- 小模型调用只把「主人说的话」发出去（不带助手回复、不带工具输出），且只发预筛命中的轮次；用量记在 `soul/mind/llm-usage.jsonl`。
- 第一次启动后记忆库是空的：只保留整篇人格内核 `kernel.md` 与 `traits.json` 里的生长倾向，之后的记忆全靠 ingest 从你自己的 DSH 会话里长出来。
- 仓库里自带的人格（`runtime/soul/kernel.md` + `traits.json`，编译产物 `runtime/shared-fish/persona.md`）是一个**通用示例模板「小鲸」**，不含任何真实用户的身份、称呼或经历。想换成你自己的角色：改 `runtime/soul/kernel.md` / `traits.json` 后跑 `node runtime/soul/compile.mjs`；数据目录里则改 `soul/kernel.md` / `soul/traits.json` 后跑 `node soul/compile.mjs --apply`（或直接在控制台「人格内核」页签整篇编辑保存）。别手改 `shared-fish/persona.md`，它是编译产物，会被下一次编译覆盖。

## 仓库目录结构

```
dsh-soul-mind/
  package.json            dsh.bundle.patch 指向 cordis.patch.yml
  cordis.patch.yml        插入 soul-mind 插件行（含全部配置默认值）
  index.js                Host 插件：部署 / 提示词段 / 定时同步 / 控制台守护
  locale/zh.json en.json  插件页显示名与说明
  docs/                   详情图（DETAIL.md / DETAIL.zh.md + preview*.svg）
  icon.svg                插件图标
  test/smoke.mjs          插件级冒烟（模拟全新 DSH_HOME）
  test/upgrade.test.mjs   升级/重装数据保护自检（模拟已有数据换新版插件）
  runtime/soul/           灵魂运行时（自包含）
    kernel.md traits.json compile.mjs   人格内核（整篇）与编译器
    asset-history.json    历次公开发布的 traits/内核 默认哈希（判断老用户哪些源文件没改过）
    kernel/（仅旧版）       v1.0.0 的六篇分篇；新版已合并为 kernel.md，旧数据目录会在同步时自动合并
    mind/                 store/extract/retrieve/decay/embed/graph/rerank/cognition/work/llm-extract/ingest/live/cli/…
    mind/models/          （安装后生成）bge-small-zh-v1.5（向量），ONNX q8，离线可用
    mind/node_modules/    （安装后生成）@huggingface/transformers + 本平台 onnxruntime-node
    studio/               本地控制台（server.mjs + public/index.html）
    tests/                44 项单测（node --test tests/soul.test.mjs）
  runtime/shared-fish/persona.md   由内核 + traits 编译出的人格（不含活页）
```

### 关于模型文件

- `runtime/soul/mind/models/Xenova/bge-small-zh-v1.5/`（约 23 MB）**1.1.1 起不再随仓库携带**，由 `scripts/install-deps.mjs` 在安装时下载；下好后向量检索完全离线可用。
- 重排模型 `Xenova/bge-reranker-base`（q8 ONNX，约 266 MB）**不随仓库分发**：单个文件超过 GitHub 100 MB 上限，Git LFS 又不会被 `pnpm add git+…` 自动拉取。缺失时 `rerankAvailable()` 返回 false，检索自动跳过重排、退回原顺序，不影响其它功能。
- 想要重排：把模型放到 `<数据目录>/soul/mind/models/Xenova/bge-reranker-base/`（`config.json`、`tokenizer.json`、`tokenizer_config.json`、`onnx/model_quantized.onnx`），或用 `SOUL_RERANK_MODEL` 指向别的本地模型目录；`SOUL_RERANK_OFF=1` 可显式关闭。
- `node_modules` 裁剪到 Windows x64（onnxruntime-node 的 win32-x64 二进制）。macOS/Linux 需在 `runtime/soul/mind` 下重新 `npm install`。

## 验证

```bash
cd runtime/soul
node --test tests/soul.test.mjs        # 单测
node compile.mjs --check               # 人格编译一致性
node mind/cli.mjs stats                # 记忆库统计
node mind/cli.mjs evolve --dry         # schema/反思演练
node mind/cli.mjs usage                # token 账本
node ../../test/smoke.mjs              # 插件级冒烟（会在仓库上级目录建 _soul_plugin_test）
node test/upgrade.test.mjs            # 升级/重装数据保护自检（仓库根目录运行）
node test/register-prompt.test.mjs    # registerPrompt 开关自检（默认注入 / 空值兜底 / 仅显式 false 不注册）
```

## 已知边界

- 1.1.1 起 `node_modules` 按安装平台现装（`scripts/install-deps.mjs`），Windows / macOS / Linux 各自拿到对应的 onnxruntime native；离线部署需整目录拷贝。
- 依赖或模型没装成时，插件照常启动，向量检索降级为「关键词 + 记忆图」（`runtime/soul/mind/*.log` 会记一条原因），执行 `node scripts/install-deps.mjs` 可补齐。
- 情绪/抽取依赖小模型时受其速率限制（429 已退避+限速+预筛+批量）。
- 引用回声过滤是词面启发式，完全换词复述仍可能漏；schema/反思主题是本地 bge 向量聚类 + 可选小模型命名。
- 人格注入完全由本插件负责：`registerPrompt` 默认 `true`，不读取任何外部插件或 profile 状态；只有显式 `false` 才关闭。
