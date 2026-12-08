# dsh-plugins

DeepSeek Harness（下称 DSH）是运行在 Windows 上的桌面 AI agent 工作台，支持通过 Cordis 插件（DSH 的插件机制，用 JavaScript 写、以目录为单位注册）扩展界面与工具。这个仓库收录我为它写的六个自研插件，同时作为换设备时恢复工作流的源。

每个插件目录内有单独的 README 记录完整设计与用法，本页只讲每个插件解决什么问题、怎么装。

## 插件一览

| 插件 | 一句话 | 给谁用 |
|---|---|---|
| [dsh-mcp-settings](dsh-mcp-settings/README.md) | 给 MCP 服务器一个设置页：8 个托管槽位，可添加、启停、删除、测试连接；另加「会话权限」开关：一键设置新会话默认权限预设并可同时切换全部运行中会话（danger-full-access 带警告与二次确认） | 人（设置界面）+ agent（7 个管理工具） |
| [dsh-mcp-retry](dsh-mcp-retry/README.md) | MCP 通道报告会话失效（Session not found）时自动重连该服务器并重新注册工具，再提示模型重新调用；对 profile 内所有 MCP 工具调用生效 | 自动生效，人和 agent 都不需要操作 |
| [dsh-custom-subagents](dsh-custom-subagents/README.md) | 把每类 subagent 定义成一个独立的委派工具：描述自己写，默认模型按类型配，可选 Agent 预设和深度上限；DSH 自带的 subagent / subagent_fork 也能按预设指定默认模型；在「设置 → 自定义 subagent」页可视化增删改，也有三个 agent 工具读写同一份配置；子代理走 DSH 自带的 subagent 服务 | 人（设置页）+ agent（每条定义一个工具，另加 3 个管理工具） |
| [dsh-draft-keeper](dsh-draft-keeper/README.md) | 把「新会话」页里还没发出去的草稿按工作区存一份，切会话、切工作区回来还能接着写；发出首条消息、清空草稿或满 3 天后释放 | 自动生效，人不用操作 |
| [dsh-wsl-workspaces](dsh-wsl-workspaces/README.md) | 把 WSL 里的项目目录注册成 DSH 工作区，并在会话处一键打开匹配的终端 | 人 + agent（1 个注册工具） |
| [dsh-git](dsh-git/README.md) | 21 个 git 工具：9 个只读、12 个写仓库与访问远端，破坏性操作需显式确认 | agent（DSH 插件或 MCP 两种接入） |

### dsh-mcp-settings —— MCP 服务器设置页

DSH 自带 MCP（Model Context Protocol，模型连接外部工具的协议）客户端，但没有配置界面：往常要在 profile（DSH 的用户配置目录）的 patch 文件里手写服务器条目。这个插件在「设置 → MCP 服务器」加了管理页：

- **stdio**（本地命令）与 **streamable-http**（远程地址）两种服务器都能加，环境变量和请求头逐行填写；
- 每张卡片可**测试连接**：临时挂一个内存里的客户端去握手并列出工具数，失败时给出真实错误，全程不写入 profile；
- 保存动作通过 DSH 的配置编辑器写进当前 profile，之后 MCP 客户端原地重连，不用重启 DSH。

### dsh-mcp-retry —— MCP 会话失效后自动重连

有状态的 MCP 服务器在重启后会忘记所有客户端会话，会话闲置超时也会被清掉。此后每次工具调用都报 `Session not found. Please re-initialize.`，而且一直如此：DSH 自带的 MCP 客户端只在传输层关闭后才重连，这种失败不会关闭传输层。以前只能到「MCP 服务器」设置里把该服务器停用再启用。这个插件把恢复接了过来：

- **触发条件**：插件监听 DSH 工具注册表的每次工具调用，只处理 `mcp__<服务器>__<工具>` 形式的 MCP 工具。只有 DSH 自带的 MCP 客户端以通用错误码 `MCP_REQUEST_FAILED` 报出、并且消息里写明会话失效（默认识别 `Session not found`、`session expired`、`session terminated` 等写法）的失败才会触发恢复。普通的工具报错、超时和连接断开都不处理，因为这类请求可能已经执行过，再调一次会让工具执行两遍。
- **恢复方式**：默认先关闭失效会话的传输层。DSH 的 MCP 客户端发现传输层关闭后，会按自己的重连间隔（从 0.5 秒起逐步加长）重新握手、建立新会话并重新注册工具，插件和该服务器的配置行都不用重启。8 秒内工具没有回来，插件改为原地重启该服务器的 MCP 客户端行，沿用当前配置。
- **模型看到什么**：工具重新注册后，这次调用以一条明确的错误结束，写明会话已过期、服务器已重连、请重新调用。插件不在同一步里替模型重放这次调用：该步放行的是重连前的那份工具定义，重连后注册的是新的一份。
- **防止反复重启**：同一时间同一台服务器只做一次恢复，恢复期间到达的调用等它结束。恢复后如果服务器没有再应答过任何调用，60 秒内不会再次自动恢复。

### dsh-custom-subagents —— 自定义 subagent 类型

DSH 内置的 `subagent` 工具能派子代理，也能配默认模型和预设，但工具描述是固定文案，模型只能靠工具名区分不同种类的子代理。这个插件让每一类子代理成为一个独立的工具：

- 在「设置 → 自定义 subagent」页增删改类型：工具名、描述、默认模型（提供方和模型下拉选择，推理强度按模型公布的档位选）、可选的 Agent 预设和深度上限；保存后插件立即重载，新工具马上可用；
- 同一页按 Agent 预设列出 DSH 自带的 `subagent` 和 `subagent_fork`，可分别指定默认模型；写入的是该预设行的配置（DSH 的既定机制），`!!js` 条件原样保留，清除后与内置相同时覆盖自动删除，升级后内置列表变了会提示并一键重新套用；
- 每次调用都走 DSH 自带的 `ctx.subagents` 服务（注册 subagent 后端、启动子代理的服务），参数与内置工具一一对应，所以完成通知、并发上限、命名和冷恢复的行为与内置 `subagent` 完全一致；
- 保存走 DSH 的配置编辑器写进 profile，页面不直接改文件；保存后应答可能因重载丢失，页面会读回配置比对，不把"没收到应答"当成失败；
- 配置错误在保存和加载时都用同一套规则校验，行不会带着一份坏配置启动；
- 零 npm 依赖，不引入 DSH 的包，只用 `ctx` 上的服务；`custom_subagent_list` / `custom_subagent_save` / `custom_subagent_builtin_save` 三个 agent 工具与页面共用同一套读写函数；实跑过完整的派发、保存和内置工具默认模型的设置与清除。

### dsh-draft-keeper —— 新会话草稿按工作区保留

「新会话」页的输入框是下一条消息唯一存在的地方：还没发出去，会话日志里就没有记录。切到别的会话或工作区，这段字就没了，回来只剩空输入框。这个插件按工作区存一份：

- **镜像**：会话还没发出第一条消息时，每次打字停顿（250 毫秒）就把草稿抄进按工作区划分的 stash，切视图时立刻落盘；
- **恢复**：打开一个还没有消息的会话、且输入框是空的，就把该工作区的草稿写回输入框；输入框正忙、带附件、或用户已经动过键盘时都不写；
- **释放**：发出第一条消息、把有内容的草稿删空（包括在停顿期内切走）、或满 3 天，草稿被丢弃；
- 已有消息的会话一概不碰，草稿仍走 DSH 自己的按会话机制；
- 数据存在浏览器的 `localStorage`（最多 20 个工作区、单条 2 万字符），不进会话日志，删掉这个键也不会丢东西；插件不写任何可见界面。

### dsh-wsl-workspaces —— WSL 工作区与终端

- 侧边栏底部「WSL 项目」按钮打开面板，填发行版名与 Linux 路径（或直接贴 `\\wsl.localhost\...` 这种 UNC 路径，即 `\\` 开头的 Windows 网络路径写法），该目录就出现在 DSH 工作区列表里，新会话直接以它为起点；
- 会话头部和会话列表的「...」菜单里有两个终端按钮：WSL 目录开 WSL shell，Windows 目录开 Windows Terminal（缺失时退回 PowerShell / cmd）；
- 打开逻辑按会话当前工作目录自动选启动器，agent 用 `working_directory` 切换目录后按钮跟着走。

### dsh-git —— 给 agent 的 21 个 git 工具

让模型在对话里直接操作 git 仓库，而不必借道 shell 命令：

- 只读 9 个：`git_status`、`git_diff`、`git_log`、`git_show`、`git_blame`、`git_grep`、`git_rev_parse`、`git_repos`、`git_worktrees`；
- 写仓库与远端 12 个：`git_stage`、`git_commit`、`git_checkout`、`git_branch`、`git_tag`、`git_stash`、`git_remote`、`git_merge`、`git_reset`、`git_sync`、`git_clone`、`git_init`；
- 安全设计：
  - 强推、硬重置、强删分支等 9 类破坏性操作，必须显式传 `confirm: true` 才执行；
  - 分支名、ref、URL 等参数拒绝以 `-` 开头的值，防止被当成 git 选项注入；
  - 不读取也不保存任何凭证；
- 零 npm 依赖，只用 Node.js 内置模块；`test/run-all.mjs` 提供 134 个场景的回归套件；另附独立的 MCP 服务端入口 `mcp-server.mjs`，不改 DSH 配置也能接入。

## 目录结构

```
dsh-plugins/
├── dsh-mcp-settings/     MCP 设置页插件
│   ├── index.js          宿主侧：槽位管理、agent 工具、路由
│   ├── client.js         浏览器侧：设置页面
│   └── cordis.patch.yml  插件与 8 个 MCP 槽位的注册清单
├── dsh-mcp-retry/        MCP 会话失效后自动重连的插件
│   ├── index.js          宿主侧：配置校验、工具调用包装、传输层补丁安装
│   ├── lib/              失效判定、恢复协调、传输层补丁
│   └── test/             单元测试，以及一台可让会话过期的测试用 MCP 服务器
├── dsh-custom-subagents/ 自定义 subagent 类型的插件
│   ├── index.js          宿主侧：配置校验、每条定义注册一个委派工具、设置页路由、管理工具
│   ├── client.js         浏览器侧：「设置 → 自定义 subagent」页
│   └── cordis.patch.yml  插件行与示例定义（code_reviewer）
├── dsh-draft-keeper/     新会话草稿按工作区保留的插件
│   ├── index.js          宿主侧：无行为（纯浏览器侧插件）
│   ├── client.js         浏览器侧：输入框草稿的镜像与恢复
│   └── test/             行为自检脚本（只测逻辑，不验证浏览器）
├── dsh-wsl-workspaces/   WSL 工作区插件
│   ├── index.js          宿主侧：路径翻译、终端启动路由
│   └── client.js         浏览器侧：WSL 面板、终端按钮
└── dsh-git/              git 工具插件
    ├── index.js          DSH 插件入口：注册 21 个工具
    ├── mcp-server.mjs    MCP 服务端入口（JSON-RPC 2.0）
    ├── lib/              公共运行时与工具实现
    ├── docs/CONTRACT.md  实现约定
    ├── install/          注册到 profile 的安装与回滚脚本
    └── test/             134 场景回归套件
```

## 装到 DSH（新设备恢复）

前置条件：已安装 DSH 桌面版，且 DSH 自带的 Node.js 与 pnpm（Node.js 的包管理器）可用。

1. 把仓库克隆到用户目录下（路径建议保持纯 ASCII）：

   ```powershell
   git clone https://github.com/KAITO-XI/dsh-plugins.git "$env:USERPROFILE\dsh-plugins"
   ```

2. 注册插件（任选其一）：

   ```powershell
   # 方式一：dsh-git 自带的脚本（会先备份 profile 再写入）
   powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\dsh-plugins\dsh-git\install\install.ps1"

   # 方式二：DSH 自带的命令行入口，对每个插件执行一次
   dsh plugin --profile desktop add "$env:USERPROFILE\dsh-plugins\<插件目录>"
   ```

3. 在 profile 目录执行 `pnpm install` 重建依赖链接，然后重启 DSH。

每个插件的实际注册结果是 profile 的 `package.json` 里多一条 `"@local/<插件名>": "link:<绝对路径>"` 依赖，`dsh.profile.bundles` 数组多一项。换设备后用户名不同时，`link:` 路径需要改成新用户的路径。

## 不入库的内容

`dsh-git/install/backups/` 是安装脚本对本机 profile 的快照，包含内网服务地址，属本机私有内容，已在 `.gitignore` 中排除。克隆后首次运行安装脚本会重新生成。
