# @local/dsh-git

给 DeepSeek Harness（下称 DSH）里的 AI agent 提供 21 个 git 工具：9 个只读、12 个会改仓库或访问远端。
这些工具通过 DSH 的插件接口 `ctx.tools.register` 注册成模型可以直接调用的工具，名字就是 `git_status`、`git_commit` 这种。
同一套工具定义还有一个 MCP（Model Context Protocol，模型与工具之间的通信协议）服务端入口，用于在不改动 DSH 配置的情况下接入。

- 只使用 Node.js 自带模块（`node:child_process`、`node:fs`、`node:path`），不引用任何 `@deepseek-ai/*` 包。
- 所有 git 调用都用 `execFile` 直接执行，不经过命令行解释器；参数里带 `-C <仓库路径>`、`--no-pager` 和 `core.quotepath=false`，输出按 UTF-8 解码，并设置超时与输出长度上限。
- 除模型主动调用 `git_sync`（拉取/推送）和 `git_clone`（克隆）之外不联网；不读取、不保存任何凭证。

## 当前安装状态（2026-11-04 13:19 记录）

| 接入方式 | 状态 | 工具名在模型侧的样子 |
| --- | --- | --- |
| 原生插件（`@local/dsh-git`） | 已写入 `desktop` profile（DSH 的用户配置目录），**尚未重启 DSH**，因此还没被加载过 | 重启后是 `git_status` 这种干净名字 |
| MCP 服务端（`mcp-server.mjs`） | 已挂到 DSH 预置的 MCP 服务位置第 2 号（槽位 2），连接状态为 active（已连接），已发现 21 个工具 | `mcp__git__git_status` 这种带前缀的名字 |

两种方式可以同时存在。如果确认原生插件在重启后正常工作，又想只保留一套工具，把槽位 2 停用即可（对应工具 `mcp_server_toggle`，参数 `slot: 2, enabled: false`）。

## 安装（desktop profile）

脚本随插件一起放在本目录，不依赖最初开发时的工作区是否还在：

```powershell
# 1. 安装或升级。脚本会先把 profile 的 package.json、cordis.patch.yml、pnpm-lock.yaml 复制到 install\backups\<时间戳>\
powershell -ExecutionPolicy Bypass -File C:\Users\kaizhuo.xi\dsh-plugins\dsh-git\install\install.ps1

# 2. 重启 DeepSeek Harness，让新的插件模块被加载
# 3. 需要撤销时（-DryRun 只打印要做什么）
powershell -ExecutionPolicy Bypass -File C:\Users\kaizhuo.xi\dsh-plugins\dsh-git\install\rollback.ps1
```

安装脚本把本目录（`%USERPROFILE%\dsh-plugins\dsh-git`，纯 ASCII 路径，避免 pnpm（Node.js 的包管理器，DSH 自带）的依赖记录里出现中文字符）
用 DSH 自带的命令行入口 `dsh plugin --profile desktop add <绝对路径>` 写进 profile。
写入结果有两处：profile 的 `package.json` 里多一条 `"@local/dsh-git": "link:C:/Users/<用户名>/dsh-plugins/dsh-git"`，
`dsh.profile.bundles` 数组末尾多一项 `@local/dsh-git`。

## MCP 接入（不改 profile，也不需要重启）

```jsonc
// mcp_server_save 的 config 参数，槽位 2 到 8 任选
{
  "serverName": "git",
  "transport": "stdio",
  "command": "C:\\nvm4w\\nodejs\\node.exe",
  "args": ["C:\\Users\\kaizhuo.xi\\dsh-plugins\\dsh-git\\mcp-server.mjs"],
  "cwd": "C:\\Users\\kaizhuo.xi\\dsh-plugins\\dsh-git"
}
```

`cwd` 决定省略 `path` 参数时，工具从哪个目录开始找 git 仓库；实际使用建议每次都传 `path`，避免依赖这个默认值。
协议实现说明：按行分隔的 JSON-RPC 2.0（一种用 JSON 表达调用的消息格式），同时接受带 `Content-Length` 头的分帧输入；`initialize` 回显客户端提议的协议版本，客户端提议的版本不在支持列表里时回 `2025-11-25`。

## 目录内容

只保留运行与维护需要的内容，选型与审计报告不随插件保留（留在原工作区 `D:\工作日志\git-plugin-eval\docs\`）。

| 路径 | 作用 |
| --- | --- |
| `index.js`、`lib/`、`mcp-server.mjs`、`package.json`、`cordis.patch.yml`、`locale/`、`icon.svg` | 插件本体 |
| `install\install.ps1`、`install\rollback.ps1` | 注册到 profile 与回滚；profile 快照在 `install\backups\<时间戳>\` |
| `docs\CONTRACT.md` | 实现约定：工具、参数、输出格式、必守规则 |
| `test\` | 独立验证套件，入口 `test\run-all.mjs`（134 个场景）；改动插件后用它回归 |

## 工具清单

每个工具都有一个可选参数 `path`：可以是仓库根目录，也可以是仓库里的任意路径；省略时使用服务进程的当前工作目录。
返回值是给模型阅读的紧凑文本，不是 JSON；超过 `maxChars`（默认 20000 字符）会截断，并在末尾注明总长度。

### 只读（9 个）

| 工具 | 关键参数 | 作用 |
| --- | --- | --- |
| `git_status` | `limit` | 打印当前分支、上游分支、领先/落后提交数，以及已暂存、未暂存、未跟踪、冲突四组文件 |
| `git_diff` | `mode`（worktree/staged/head/commit/range）、`ref`、`base`、`paths`、`stat`、`context` | 按指定对象输出补丁文本，或只输出改动统计 |
| `git_log` | `ref`、`count`、`paths`、`author`、`since`、`format`（oneline/short/full） | 打印提交历史 |
| `git_show` | `ref`（必填）、`file` | 打印某次提交的统计与补丁，或某个版本里指定文件的内容 |
| `git_blame` | `file`（必填）、`ref`、`startLine`、`endLine` | 逐行给出最后一次修改该行的提交、日期和作者 |
| `git_grep` | `pattern`（必填）、`paths`、`caseSensitive`、`maxResults` | 在已跟踪的文件内容里搜索 |
| `git_rev_parse` | `ref` | 把分支名、标签或提交号解析成完整提交哈希，并给出仓库根目录、git 目录、是否处于分离头指针状态 |
| `git_repos` | `root`（必填）、`maxDepth`、`limit` | 在指定父目录下逐层查找 git 仓库，跳过 `node_modules` 这类目录 |
| `git_worktrees` | — | 列出仓库的 worktree（同一仓库的多个检出目录） |

### 写仓库与访问远端（12 个）

「需要确认」列的含义：这些操作会丢弃改动或改写历史，调用时必须显式传 `confirm: true`，否则直接报错并且不执行任何 git 命令。

| 工具 | 关键参数 | 需要确认的操作 |
| --- | --- | --- |
| `git_stage` | `paths`、`all`、`update`、`unstage` | — |
| `git_commit` | `message`（必填）、`paths`、`amend`、`allowEmpty`、`noVerify` | `amend` |
| `git_checkout` | `ref`、`create`、`paths`、`force`、`detach` | `force` |
| `git_branch` | `action`（list/create/delete/rename/set-upstream）、`name`、`newName`、`ref`、`force`、`includeRemote` | `force`（用于 `git branch -D` 强删未合并分支） |
| `git_tag` | `action`（list/create/delete）、`name`、`message`、`ref`、`pattern`、`force` | `delete`、`force` |
| `git_stash` | `action`（list/push/pop/apply/drop/show）、`message`、`index`、`paths`、`includeUntracked` | `drop` |
| `git_remote` | `action`（list/add/remove/rename/set-url）、`name`、`url`、`newName` | `remove` |
| `git_merge` | `action`（start/abort/continue）、`ref`、`noFf`、`message` | — |
| `git_reset` | `mode`（soft/mixed/hard）、`ref` | `hard` |
| `git_sync` | `action`（fetch/pull/push）、`remote`、`branch`、`setUpstream`、`force`、`prune`、`rebase`、`tags` | `force`（推送时使用 `--force-with-lease`） |
| `git_clone` | `url`（必填）、`target`（必填）、`branch`、`depth`、`recursive` | 目标目录已存在且非空时 |
| `git_init` | `path`（必填）、`initialBranch` | — |

## 安全设计与已知限制

- 破坏性操作在缺少 `confirm: true` 时直接报错，且不会执行任何 git 命令。实现位置：`lib/tools-write.mjs` 的 `requireConfirm`，共覆盖 9 类操作（见上表「需要确认」列）。
- 分支名、标签名、远端名、ref、URL、克隆目标这些参数不接受以 `-` 开头的值。git 在这些参数位置不接受 `--` 分隔符，以 `-` 开头会被 git 当成选项，例如 `ref: "--force"` 会绕开确认开关，`remote: "--upload-pack=calc.exe"` 会让 git 执行任意程序。这类值一律报错。
- 交互式提示全部关闭（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`）。没有凭证时网络命令会快速失败，并提示需要配置凭证，不会卡住等输入。
- 超时：本地命令 30 秒，`git_sync` 180 秒，`git_clone` 600 秒。超时会杀掉 git 子进程并报错。
- 输出上限：单次默认 20000 字符，`maxChars` 可调，最大 200000 字符。
- 二进制文件不读取内容，只在 status 和 diff 的路径统计里出现。
- 合并冲突需要模型自己编辑文件解决；工具只负责在冲突解决后提交，或者中止合并。
- 工具不缓存、不持有跨调用的状态（git 自身的仓库状态除外）。

## 开发与测试

```
impl/dsh-git/
  index.js            插件入口，向 DSH 的 tool registry 注册 21 个工具
  mcp-server.mjs      MCP 服务端入口（按行分隔的 JSON-RPC 2.0）
  lib/git.mjs         公共运行时代码：执行 git 进程、定位仓库、解析状态、截断输出、确认开关
  lib/tools-read.mjs  9 个只读工具
  lib/tools-write.mjs 12 个写仓库与访问远端的工具
  docs/CONTRACT.md    实现约定：工具、参数、输出格式、必守规则
  test/               独立验证套件，入口 test/run-all.mjs
```

改动插件后先跑 `test\run-all.mjs` 回归；实现层面的强制约定见 `docs\CONTRACT.md`。选型与验证报告不在插件目录内。
