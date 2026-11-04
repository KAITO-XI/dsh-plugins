# `@local/dsh-git` 实现契约（Lead 冻结版 v1）

本文件是工具实现方 / 适配器方 / 验证方唯一接口约定。`lib/git.mjs`（共享运行时）已由 Lead 写完，**不要修改**；缺 helper 就在自己模块内实现。

## 0. 目标与边界

给 DSH agent 提供一套 git 工具（`git_status` / `git_diff` / `git_commit` …），装进 `desktop` profile 后由 `ctx.tools.register` 注册成原生工具；同一套工具定义另由 `mcp-server.mjs` 通过 MCP stdio 暴露（零重启通道）。

**硬约束**
- 只依赖 Node 内置模块（`node:child_process` / `node:fs` / `node:path` / `node:os`），**禁止** `import '@deepseek-ai/*'`（profile 的 node_modules 里没有这些包）。
- 禁止 shell：一律 `execFile` + 固定 argv（用 `lib/git.mjs` 的 `runGit`/`gitOrThrow`）。
- 禁止 `console.log`（MCP stdio 下会污染协议帧）；需要日志时用 `process.stderr.write`，且默认静默。
- 工具 `execute` 返回**字符串**（给模型看的文本），失败抛 `Error`（消息必须可执行：说清哪里错、怎么改调用）。
- 每个工具都要能独立工作，不依赖调用顺序、不缓存跨调用的状态（git 自身状态除外）。

## 1. 文件与所有权

| 文件 | 所有者 | 说明 |
| --- | --- | --- |
| `lib/git.mjs` | Lead（已冻结） | `resolveGitExecutable` / `gitEnv` / `normalizeInputPath` / `baseDirectory` / `resolveRepo` / `runGit` / `gitOrThrow` / `truncate` / `clampNumber` / `requireConfirm` / `textOutput` / `maskUrl` / `parsePorcelainStatus` / `renderStatus` / `defineGitTool` / 常量 |
| `lib/tools-read.mjs` | dev-read | 只读工具，导出 `createReadTools()` → 工具定义数组 |
| `lib/tools-write.mjs` | dev-write | 写/网络工具，导出 `createWriteTools()` → 工具定义数组 |
| `index.js` | Lead | cordis host 插件（`name` / `inject = ['tools']` / `apply`） |
| `mcp-server.mjs` | Lead | MCP stdio 适配器（复用上面两个工厂） |
| `package.json` / `cordis.patch.yml` / `locale/*.json` / `icon.svg` / `README.md` | Lead | 打包与安装元数据 |
| `test/**` / `docs/impl-verification.md` | verifier | 独立测试与验证报告 |
| `scratch/<名字>/` | 各自 | 临时脚本/仓库，互不干扰 |

## 2. 工具定义写法（必须逐字遵守）

```js
import { defineGitTool, baseDirectory, resolveRepo, gitOrThrow, truncate, clampNumber } from './git.mjs'

export function createReadTools() {
  return [
    defineGitTool({
      name: 'git_status',
      description: '…（英文，一句话说清用途 + 何时该用）',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Repository path (defaults to the workspace root). Accepts a directory inside the repo.' },
          limit: { type: 'number', description: 'Maximum entries per section. Default 400.' },
        },
        required: [],
      },
      async execute(args) {
        const repo = await resolveRepo(baseDirectory(args))
        // …
        return 'text'
      },
      presentCall: (args) => ({ card: 'generic', title: `git status ${args.path ?? ''}`.trim(), kind: 'read' }),
    }),
    // …
  ]
}
```

- `parameters` 允许的关键字仅：`type`/`properties`/`required`/`additionalProperties`/`items`/`enum`/`description`（DSH 支持的 JSON Schema 子集；不要用 `oneOf`/`anyOf`/`$ref`/`pattern`/`minimum` 等）。
- `output.schema` 由 `defineGitTool` 统一为 `{ type: 'string' }`，**不要自己改**。
- `presentCall` 返回 `{ card: 'generic', title: string, kind: 'read' | 'other' }`；只读工具用 `'read'`，会产生变更的用 `'other'`。
- 工具名必须是 `git_` 前缀 + 小写下划线，全局唯一（清单见 §3/§4，不得增删改名）。

## 3. 通用约定

| 约定 | 规则 |
| --- | --- |
| `path` 参数 | 每个工具第一个可选参数；用 `baseDirectory(args)` 解析，再 `resolveRepo()`。文档描述统一写 `Repository path (defaults to the workspace root). Accepts a directory inside the repo.` |
| 裸仓库（bare） | `resolveRepo()` 会返回 `bare: true`（无工作区）。`git_status` 直接输出 `status: bare repository (no working tree)` 并列出可用工具；需要工作区的命令（stage/diff/commit 等）由 git 自身报错，工具把该错误翻译成可执行提示。 |
| 位置参数不得以 `-` 开头 | ref、分支名、标签名、远端名、pattern、URL、克隆目标都必须拒绝以 `-` 开头的值（git 在这些位置不接受 `--` 分隔符，`-` 开头会被当成选项）。只有通过 `-m` 传递的 message 字段允许。 |
| 输出中文化 | 不用。输出保持英文（模型消费为主），路径/内容原样保留（中文路径必须能正确回显）。 |
| 输出体积 | 一律 `truncate(text, args.maxChars)`（默认 `DEFAULT_MAX_CHARS = 20000`）。列表类工具默认 20~40 条，`limit` 上限 5000 内自定。 |
| 二进制/大 blob | 用 `git show --stat` 或先判断 `--numstat`；不要把二进制塞进文本（`git cat-file` 不用）。 |
| 路径分隔符 | 输出统一用 git 风格 `/`（`core.quotepath=false` 已由 `runGit` 设好）；不要 `path.sep` 混入。 |
| 错误消息 | `throw new Error('git_commit: no staged changes. Stage files with git_stage first, or pass allowEmpty: true.')` —— 前缀工具名 + 事实 + 下一步。 |
| 危险操作 | 必须 `requireConfirm(args.confirm, '<动作描述>')`，并在 `description` 里写明 "requires confirm: true"。**同时必须在 `parameters.properties` 里声明 `confirm: { type: 'boolean' }`**（`additionalProperties: false` 会挡掉未声明的参数）。 |
| 网络操作 | `timeout: TIMEOUT_NETWORK`（`git_sync`）或 `TIMEOUT_CLONE`；`GIT_TERMINAL_PROMPT=0` 已由 `gitEnv()` 设好。 |
| 远程 URL | 输出前过 `maskUrl()`。 |

## 4. 只读工具清单（`lib/tools-read.mjs`，9 个）

### `git_status`
- 参数：`path?`, `limit?`（默认 400）
- 行为：`resolveRepo` → `git status --porcelain=v1 -b -z`（`-z` 必带；用 `parsePorcelainStatus` + `renderStatus`）。
- 输出：`renderStatus(repo.root, parsed, { limit })`，末尾追加一行 `run \`git\n` 提示：unstaged/staged 数
  > 不追加建议行，保持纯事实输出。

### `git_diff`
- 参数：`path?`, `mode`（enum `worktree|staged|head|commit|range`，默认 `worktree`）, `ref?`, `base?`, `paths?`（string[]）, `stat?`（bool）, `context?`（number，默认 3，范围 0–50）, `maxChars?`
- 行为：
  - `worktree` → `git diff --no-color -U<context> [--] <paths…>`
  - `staged` → `git diff --cached --no-color …`
  - `head` → `git diff HEAD --no-color …`
  - `commit` → 需要 `ref`；`git show --no-color --format=fuller -U<context> <ref> [-- <paths…>]`
  - `range` → 需要 `base`+`ref`（或 `ref` 形如 `A..B`）；`git diff A..B --no-color …`
  - `stat: true` → 追加 `--stat`（未截断的短摘要放最前面）
  - 无 `ref`/`base` 时：给出明确错误（`git_diff: mode "commit" requires ref`）。
- 输出：必要时首行摘要 `diff: <mode> · <N> file(s) changed`（用 `git diff --numstat` 统计，失败则省略），空 diff 输出 `diff: <mode> · no changes`。

### `git_log`
- 参数：`path?`, `ref?`（默认 `HEAD`）, `count?`（默认 20，上限 500）, `paths?`, `author?`, `since?`（如 `2 weeks ago` / `2026-01-01`）, `format`（enum `oneline|short|full`，默认 `short`）, `maxChars?`
- 行为：`git log --no-color --date=short --pretty=format:'%h %ad %an %s'`（`short`）/ `'%H %ad %an <%ae> %s'`（`full`）/ `'%h %s'`（`oneline`），`-n <count>`，附加 `--author`/`--since`/`--` paths。
- 输出：`log: <ref> · <N> commit(s)` + 行；空时 `log: <ref> · no commits`。

### `git_show`
- 参数：`path?`, `ref`（必填）, `file?`, `maxChars?`
- 行为：有 `file` → `git show <ref>:<file>`（文件内容，截断）；无 `file` → `git show --no-color --stat --format=fuller <ref>` 后接 diff（`-U3`，受 maxChars 约束）。
- 输出：`show: <ref>` 头 + 内容。

### `git_blame`
- 参数：`path?`, `file`（必填）, `ref?`, `startLine?`, `endLine?`, `maxChars?`
- 行为：`git blame --line-porcelain` 太重，用 `git blame --date=short -s -L <start>,<end> -- <file>`（无行范围则整文件）。
- 输出：`blame: <file>@<ref|HEAD>` + 每行 `<sha8> <date> <author> <line text>`。

### `git_grep`
- 参数：`path?`, `pattern`（必填）, `paths?`, `caseSensitive?`（默认 true）, `maxResults?`（默认 50）
- 行为：`git grep -n --no-color [ -i ] -e <pattern> [-- <paths…>]`，用 `-z`? 不需要；用 `-n`；限制行数后自行截断。
- 输出：`grep: <N> match(es) for "<pattern>"` + `<path>:<line>:<text>`；无匹配 `grep: no matches`。

### `git_rev_parse`
- 参数：`path?`, `ref?`（默认 `HEAD`）
- 行为：`git rev-parse <ref>` + `--abbrev-ref HEAD` + `--show-toplevel` + `--is-inside-work-tree`；不存在时 `git rev-parse --verify` 失败要给出清晰错误。
- 输出：`repo`, `gitDir`, `ref: <ref>`, `sha`, `head: <branch>`, `detached: yes|no`。

### `git_repos`
- 参数：`root`（必填）, `maxDepth?`（默认 3，上限 6）, `limit?`（默认 50）
- 行为：广度优先遍历 `root`，遇到含 `.git`（目录或文件）的目录即记为仓库并**不下钻**；跳过 `.git`、`node_modules`、`dist`、`build`、`__pycache__`、`.venv`、`venv`、`target`、`.idea`、`bin`、`obj`（大小写不敏感）；`maxDepth`/`limit` 到限即停；权限错误静默跳过。
- 输出：`repos under <root>: <N>` + 每行 `<绝对路径>`（按路径排序）；无结果时给一行提示。

### `git_worktrees`
- 参数：`path?`
- 行为：`git worktree list --porcelain`
- 输出：`worktrees: <N>` + `主` 标记（第一个 = main worktree）+ `branch`/`sha`/`path`；`bare`/`detached` 标注。

## 5. 写/网络工具清单（`lib/tools-write.mjs`，12 个）

> 统一规则：写操作成功后输出「做了什么 + 新状态摘要」（分支/HEAD 变化），便于模型决定下一步；不要只回 `ok`。

### `git_stage`
- 参数：`path?`, `paths?`（string[]）, `all?`（bool，`-A`）, `update?`（bool，`-u`）, `unstage?`（bool，`reset` 取消暂存）。
- 规则：`paths` 为空且 `all`/`update` 都 false → 报错要求二选一；`unstage` 与 `all` 互斥（需要整体取消暂存时用 `git_reset mode: "mixed"`）。
- 行为：stage → `git add -A` / `git add -u` / `git add -- <paths…>`；unstage → `git reset -q HEAD -- <paths…>`（无 paths 且 all → `git reset -q`）。
- 输出：`staged: <N> path(s)` + 每行 `+ path`；unstage 输出 `unstaged: …`。

### `git_commit`
- 参数：`path?`, `message`（必填）, `paths?`, `amend?`（需 `confirm: true`）, `allowEmpty?`, `noVerify?`。
- 行为：`git commit -m <message>`（`paths` 存在时先 `git add -- <paths…>` 再提交）＋ `--amend` / `--allow-empty` / `--no-verify`。
- 拒绝：`amend` 且无 `confirm` → `requireConfirm`；暂存为空且无 `allowEmpty` → 明确错误（提示用 `git_stage`）。
- 输出：`committed <shortsha> <subject>` + `branch: <head> · <ahead/behind 或 clean>`；`amend` 时改述 `amended <sha>`。

### `git_checkout`
- 参数：`path?`, `ref?`, `create?`（string，新建并切换到该分支）, `paths?`（string[]，恢复工作区文件）, `force?`（需 `confirm: true`, 用于 `--force` 丢弃本地修改）, `detach?`（bool）。
- 行为：
  - `create` → `git checkout -b <create> [<ref>]`
  - `paths` → `git checkout [-- ] -- <paths…>`（恢复文件）；`force` 时 `git checkout --force <ref>`
  - 仅 `ref` → `git checkout <ref>`（`detach` 时 `--detach`）
  - 都没有 → 报错。
- 输出：`checked out <ref>` / `restored <N> file(s)` + 当前 `HEAD`/分支。

### `git_branch`
- 参数：`path?`, `action`（enum `list|create|delete|rename|set-upstream`，必填）, `name?`, `newName?`, `ref?`, `force?`（需 confirm）, `includeRemote?`（bool，list 用）。
- 行为：list → `git branch -vv`（`-a` 当 `includeRemote`）+ 当前标记 `*`；create → `git branch <name> [<ref>]`（已存在报错让用 checkout/create）；delete → `git branch -d|-D <name>`（`force` → `-D` 需 confirm）；rename → `git branch -m <name> <newName>`；set-upstream → `git branch --set-upstream-to=<ref> <name>`。
- 输出：`branches: <N>` + 行；变更类输出动作结果 + 当前分支。

### `git_tag`
- 参数：`path?`, `action`（enum `list|create|delete`，必填）, `name?`, `message?`, `ref?`, `force?`（需 confirm）, `pattern?`（list 过滤）。
- 行为：list → `git tag -l [<pattern>] --sort=-creatordate` + `--format`（有 message 时 `%(refname:short) %(creatordate:short) %(subject)`）；create → 有 `message` 用 `git tag -a <name> -m <message> [<ref>]`，否则轻量 tag；delete → `git tag -d <name>`（**必须 `confirm: true`**）；`force: true` 移动已有 tag 同样需要 confirm。
- 输出：`tags: <N>` + 行；变更类输出结果。

### `git_stash`
- 参数：`path?`, `action`（enum `list|push|pop|apply|drop|show`，必填）, `message?`, `index?`（默认 0）, `paths?`, `includeUntracked?`（bool）, `confirm?`（`drop` 必须）。
- 行为：list → `git stash list --date=short`；push → `git stash push [-u] [-m msg] [-- paths]`；pop/apply → `git stash pop|apply stash@{<index>}`；drop → `git stash drop stash@{<index>}`（confirm）；show → `git stash show -p --no-color stash@{<index>}`（截断）。
- 输出：list → `stashes: <N>` + 行；其余输出 git 原始要点 + 新状态。

### `git_remote`
- 参数：`path?`, `action`（enum `list|add|remove|rename|set-url`）, `name?`, `url?`, `newName?`, `confirm?`（`remove` 必须）。
- 行为：list → `git remote -v`（`maskUrl`）；add → `git remote add <name> <url>`；remove → `git remote remove <name>`（confirm）；rename → `git remote rename <name> <newName>`；set-url → `git remote set-url <name> <url>`。
- 输出：`remotes: <N>` + `name url`；变更类输出结果。

### `git_merge`
- 参数：`path?`, `action`（enum `start|abort|continue`，必填）, `ref?`, `noFf?`（bool）, `message?`。
- 行为：start → `git merge [--no-ff] [-m msg] <ref>`；冲突时**不要抛错**，把 `git status --porcelain` 的冲突列表（`UU`/`AA`/`DD` 等）与 `git diff --name-only --diff-filter=U` 输出，并提示 `git_merge action: continue|abort`；abort → `git merge --abort`；continue → `git commit --no-edit`（有冲突未解决时给出明确错误）。
- 输出：`merge <ref>: clean` / `merge <ref>: conflicts in N file(s)` + 列表 + 解决提示。

### `git_reset`
- 参数：`path?`, `mode`（enum `soft|mixed|hard`，必填）, `ref?`（默认 `HEAD`）, `confirm?`（`hard` 必须）。
- 行为：`git reset --soft|--mixed|--hard <ref>`。
- 输出：`reset(<mode>) → <sha> <subject>` + `HEAD: <branch> · <staged/unstaged 摘要>`（用 `parsePorcelainStatus` 取计数）。

### `git_sync`
- 参数：`path?`, `action`（enum `fetch|pull|push`，必填）, `remote?`（默认 `origin`）, `branch?`, `setUpstream?`（bool）, `force?`（需 confirm，push 用 `--force-with-lease`）, `prune?`（fetch 用）, `rebase?`（pull 用 `--rebase`）, `tags?`（bool）。
- 行为：fetch → `git fetch [--prune] [--tags] <remote>`；pull → `git pull [--rebase] <remote> [<branch>]`；push → `git push [--set-upstream] [--force-with-lease] <remote> [<branch>]`。
- 规则：`force` 必须 confirm；网络超时用 `TIMEOUT_NETWORK`；失败时保留 git 原始 stderr（含认证失败提示，如 `could not read Username` → 明确告知需要凭证）。
- 输出：`sync(fetch) origin` + git 摘要（`up to date` / `N files changed`）+ ahead/behind；push 成功输出新 sha 与 tracking 状态。

### `git_clone`
- 参数：`url`（必填）, `target`（必填，绝对路径或相对 workspace）, `branch?`, `depth?`（>0 时 `--depth`）, `recursive?`（bool）, `confirm?`（target 已存在且非空时必须）。
- 行为：`git clone [--branch <b>] [--depth <n>] [--recurse-submodules] <url> <target>`；`target` 已存在且非空时缺 confirm 直接拒绝；即使带了 confirm，git 本身仍然拒绝非空目录，工具把该错误翻译成「换个新目标目录」的可执行提示。
- 输出：`cloned <url> → <target>` + 默认分支 + `HEAD` sha；凭证风险提示（若含 userinfo 用 maskUrl）。

### `git_init`
- 参数：`path`（必填）, `initialBranch?`（默认 `main`）。
- 行为：目录不存在则创建；已存在 `.git` → 报错说明已初始化；`git init [-b <branch>]`。
- 输出：`initialized <path>` + `branch: <branch>` + 提示下一步（`git_remote add` / `git_commit`）。

## 6. 质量门（两个 dev 都必须自测）

1. `node --check lib/tools-read.mjs`（或 `-write`）通过。
2. 用 `scratch/<名字>/` 下自建临时仓库跑通自己每个工具的 happy path，且至少覆盖：
   - 中文文件名 + 中文提交信息（必须原样回显，不能出现 `\346\226\207` 这种八进制转义）
   - 未初始化目录 → 报错信息可执行
   - 空仓库（无提交）下 `git_log` / `git_status` / `git_diff`
   - `paths` 过滤、`limit`/`maxChars` 截断
   - 危险操作缺 `confirm` → 必须报错且**没有执行**
3. 工具定义数组结构自检：每个元素含 `name/description/parameters/output/execute/presentCall`，`parameters` 只出现 §2 允许的关键字。
4. 自测脚本放 `scratch/<名字>/`，答案（跑通的命令与关键输出）写进给 Lead 的汇报里。

## 7. 汇报要求

完成后 `send_message` 给 `lead`：实现清单（工具名 → 是否跑通）、自测覆盖项、未实现/降级项（必须有理由）、你发现的契约歧义。不要贴大段代码。
