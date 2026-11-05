# dsh-plugins

DeepSeek Harness（下称 DSH）是运行在 Windows 上的桌面 AI agent 工作台，支持通过 Cordis 插件（DSH 的插件机制，用 JavaScript 写、以目录为单位注册）扩展界面与工具。这个仓库收录我为它写的三个自研插件，同时作为换设备时恢复工作流的源。

每个插件目录内有单独的 README 记录完整设计与用法，本页只讲每个插件解决什么问题、怎么装。

## 插件一览

| 插件 | 一句话 | 给谁用 |
|---|---|---|
| [dsh-mcp-settings](dsh-mcp-settings/README.md) | 给 MCP 服务器一个设置页：8 个托管槽位，可添加、启停、删除、测试连接；另加「会话权限」开关：一键设置新会话默认权限预设并可同时切换全部运行中会话（danger-full-access 带警告与二次确认） | 人（设置界面）+ agent（7 个管理工具） |
| [dsh-wsl-workspaces](dsh-wsl-workspaces/README.md) | 把 WSL 里的项目目录注册成 DSH 工作区，并在会话处一键打开匹配的终端 | 人 + agent（1 个注册工具） |
| [dsh-git](dsh-git/README.md) | 21 个 git 工具：9 个只读、12 个写仓库与访问远端，破坏性操作需显式确认 | agent（DSH 插件或 MCP 两种接入） |

### dsh-mcp-settings —— MCP 服务器设置页

DSH 自带 MCP（Model Context Protocol，模型连接外部工具的协议）客户端，但没有配置界面：往常要在 profile（DSH 的用户配置目录）的 patch 文件里手写服务器条目。这个插件在「设置 → MCP 服务器」加了管理页：

- **stdio**（本地命令）与 **streamable-http**（远程地址）两种服务器都能加，环境变量和请求头逐行填写；
- 每张卡片可**测试连接**：临时挂一个内存里的客户端去握手并列出工具数，失败时给出真实错误，全程不写入 profile；
- 保存动作通过 DSH 的配置编辑器写进当前 profile，之后 MCP 客户端原地重连，不用重启 DSH。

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

三个插件的实际注册结果是 profile 的 `package.json` 里多一条 `"@local/<插件名>": "link:<绝对路径>"` 依赖，`dsh.profile.bundles` 数组多一项。换设备后用户名不同时，`link:` 路径需要改成新用户的路径。

## 不入库的内容

`dsh-git/install/backups/` 是安装脚本对本机 profile 的快照，包含内网服务地址，属本机私有内容，已在 `.gitignore` 中排除。克隆后首次运行安装脚本会重新生成。
