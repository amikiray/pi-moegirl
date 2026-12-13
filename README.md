# pi-moegirl

面向 Pi coding agent 的离线**萌娘百科 × Bangumi 二次元知识图谱与零说教接梗扩展**：基于 [Zzzzzzyt/moegirl-dataset](https://github.com/Zzzzzzyt/moegirl-dataset) 编译出紧凑型 30 MB 本地只读 SQLite 图谱（**45,998 名角色、5,559 部作品、5,083 位声优、2,704 项萌属性**，融合 Bangumi 角色热度权重），使用 Node 原生 `node:sqlite` **零第三方运行时依赖**。

与 `pi-poke-style`、`pi-memewiki`、Telegram（`pi-telegram`）、OneBot v11 及 Web Studio（`pi-poke-web` `[web|...]` 作用域）无缝协同：聊天顺口提到角色外号或番剧时在 `< 0.5ms` 内静默对齐设定（不张冠李戴、不背百科档案）；遇到实时版本更新或新角色公告时通过白名单 `fetch_acg_live` 工具在 `< 2s` 内直连中文官方源作答。

## 核心设计

1. **高信噪比 Aho-Corasick 实体自动机 + 三路分流 + `scanDepth = 2` 指代延续（`src/matcher.ts`、`src/index.ts`）**
   - **日常聊天静默认人（`banter`）**：构建期利用全库别名唯一度（`owner_count === 1`）、Bangumi 映射过滤及 2,704 项泛化萌属性集差，预编译出 47,062 条高区分度角色名、社区专属外号（如 `客服小祥`、`大祥老师`、`圣爱音`、`陈干活`、`快乐小虎鲸`、`魔法阿嬷`、`芙宁娜`）与作品名，单次扫描 `< 0.5ms`。
   - **跨轮短指代延续（`scanDepth = 2`）**：借鉴 SillyTavern World Info 滑动窗口机制，上一轮命中角色/作品后若紧跟短代词追问（如「她的声优呢？」「谁配的？」），自动保留 1 轮上下文；一旦切换日常话题立即清零。
   - **反百科报菜名护栏**：日常对话命中时仅作为内部背景，确保模型准确知晓角色所属作品、外号、声优与核心人设，**严禁在闲聊中背诵身高、血型、生日等设定表**。
   - **显式 ACG 问答（`explain`）**：支持「XX是谁 / 是什么角色 / 哪部番的」「XX的声优是谁 / 配过哪些角色」「XX有哪些角色」「萌百查一下XX」及跨子句指代（如「最近老刷到丰川祥子，她是谁啊？」），自动补齐完整档案并以自然口语回答。

2. **多维图谱检索（`search_moegirl`）+ 实时中文官方源查询（`fetch_acg_live`）**
   - `search_moegirl`：支持按角色名 / 社区外号 / 作品名 / 声优名检索，自动剥离「`明日方舟：终末地 干员` / `最新干员`」等泛化角色后缀并合并当前 Agent 自定义新角色；支持**多萌属性交集查询**（`attrs: ["蓝发", "败犬", "吃货"]` → `八奈见杏菜`），基于 `WITHOUT ROWID` 复合主键 `< 3ms` 返回代表角色。
   - `fetch_acg_live`：内置严格域名白名单（防 SSRF），直连《明日方舟：终末地》简体中文官网公告、萌娘百科 MediaWiki API 与 BWiki MediaWiki API，`< 2s` 返回简体中文官方译名与版本时间线，彻底消除 `bash` 网页爬虫循环与海外英文译名泄露。

3. **只读主库 + 按 Agent 隔离的自定义覆盖层（`src/store.ts`）**
   - `data/moegirl.db` 全程 `readOnly: true` 打开，多实例共享零锁竞争。
   - `$PI_CODING_AGENT_DIR/moegirl-user.db` 与 `moegirl.json` 独立存放当前机器人的自定义新番/新游角色（`/moegirl add`）与屏蔽实体（`/moegirl mute`）。

4. **防碰撞多扩展共存（`src/prompt.ts`）**
   - 独立使用 `<moegirl_wiki>...</moegirl_wiki>` 标签块并内置闭合标签转义与跨轮自动剥离，与 `<poke_style>` 和 `<meme_wiki>` 任意顺序叠加均互不覆盖。

## 安装与启用

在对应 Agent 目录的 `settings.json` 的 `packages` 中加入路径：

```json
{
  "packages": [
    "/path/to/pi-poke-style",
    "/path/to/pi-memewiki",
    "/path/to/pi-moegirl"
  ]
}
```

## 命令（`/moegirl`）

| 命令 | 说明 |
| --- | --- |
| `/moegirl` 或 `/moegirl status` | 查看开关、角色/作品/声优/萌属性规模、截止日期、自定义/屏蔽数与自动机词条数 |
| `/moegirl on` / `/moegirl off` | 开启或关闭扩展 |
| `/moegirl auto [on\|off]` | 单独开关请求前自动角色/作品识别注入（关闭后仍保留 `search_moegirl` 与 `fetch_acg_live` 工具） |
| `/moegirl max [1-5]` | 查看或设置每轮自动注入的最大实体数（默认 `2`） |
| `/moegirl scope [list\|set <k> <field=val>...\|clear [k\|all]]` | 按会话作用域（如 `web:alpha`、`web:group:*`、`onebot:group:*`）覆盖开关、`auto` 与 `max` |
| `/moegirl search <关键词>` | 按角色、外号、作品、声优或萌属性检索图谱 |
| `/moegirl attrs <属性1> <属性2> ...` | 按多萌属性交集检索角色（按 Bangumi 热度排序） |
| `/moegirl cv <声优名>` | 查询声优及其代表配音角色 |
| `/moegirl work <作品名>` | 查询作品及其代表登场角色 |
| `/moegirl add <角色名> \| <作品> \| <人设摘要> [\| <外号1、外号2>]` | 添加或覆盖当前 Agent 的自定义角色并热更新自动机 |
| `/moegirl del <名称>` / `/moegirl mute <名称>` | 删除自定义角色，或在当前 Agent 中屏蔽内置实体 |
| `/moegirl unmute <名称>` | 解除对内置实体的屏蔽 |
| `/moegirl sync` | 后台稀疏拉取上游 `Zzzzzzyt/moegirl-dataset` 最新数据重新编译图谱并热重载 |

## 测试

```bash
node --experimental-strip-types --test test/*.test.js
```
