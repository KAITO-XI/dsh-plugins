# dsh-custom-subagents

把每一类 subagent（子代理）定义成一个独立的委派工具：工具描述由你撰写，默认模型按类型分别配置。DSH 自带的 `subagent` 和 `subagent_fork` 也能在同一页指定默认模型。子代理运行在 DSH 自带的 subagent 服务上，完成通知、并发上限、命名和冷恢复（子代理的会话在进程重启后还能从日志恢复并继续）的行为与内置 `subagent` 工具相同。类型在「设置 → 自定义 subagent」页增删改，保存后立即生效。

适用版本：DSH 0.2.3-alpha.2。`package.json` 的 `engines.dsh` 字段声明了支持的 DSH 版本范围。

## 解决什么问题

DSH 内置一个 `subagent` 工具，父代理用它把任务派给一个新开的子代理。这个工具能配"用哪个后端、子代理默认用哪个模型、用哪个 Agent 预设"，但工具描述是一段固定文案，所有实例都写着 "Delegate a self-contained task to a subagent"。Agent 预设（Agent Preset）是 DSH 里决定一个代理的人设和工具集的配置。想让模型"遇到代码审查就派审查员、遇到调研就派调研员"，内置工具只能靠工具名去区分。

这个插件补上描述这一块。每条定义（下文也叫一个「类型」）生成一个工具，描述就是父代理模型决定"要不要派它、派它做什么"时读到的文字。

## 怎么用

### 设置页

打开「设置」，导航里「Agent 预设」后面多了一项「自定义 subagent」。页面从上到下：

- **子代理后端。** 一个下拉框加「应用」按钮，所有类型共用。下拉框默认 `spawn`（在 DSH 进程内新开一个子代理），另一个选项是 `fork`（子代理继承父对话已完成的轮次）。选好后点「应用」才保存并重载，所以用键盘翻看选项不会触发保存。旁边的状态标签写明这个后端当前是否已注册。
- **内置委派工具。** 按 Agent 预设分组列出 DSH 自带的 `subagent` 和 `subagent_fork`（本机有 `standard`、`ptc`、`cordis` 三个预设，共 6 行）。每行显示当前的默认模型（没有则显示「沿用父代理当前的模型」），有「设置默认模型」/「修改默认模型」和「清除」。模型表单与自定义类型相同。某个预设被覆盖后卡片右上角显示「已覆盖」；如果 DSH 升级后该预设的内置插件列表变了，卡片里会提示并给出「以最新内置列表为准重新套用」。
- **类型列表。** 每条定义一张卡片：工具名、描述、默认的模型（提供方和模型 id）、Agent 预设、深度上限，以及工具当前是否已注册。卡片上有「编辑」和「删除」；删除先点「删除」，卡片上出现「确认删除」和「取消」两个按钮，再点「确认删除」才真正删除。
- **添加类型。** 点「添加类型」打开一张表单，字段见下文「定义字段」。表单打开期间，其他卡片的「编辑」「删除」不可点，避免编辑到一半时列表变了。勾选「指定默认模型」后出现模型一组字段：模型提供方是下拉框，选定后页面才去读该提供方的模型列表；模型下拉框先显示「请选择模型…」，列表里没有的模型可以选「手动填写模型 id」自己填；推理强度按所选模型公布的档位下拉选择，留空用模型默认值，模型不支持推理强度时这一项不显示。

下拉框里如果存着一个当前列表里没有的值（比如提供方被注销、预设被删），选项会显示成「值（未找到）」而不是悄悄换成别的，保存前能看见。当前 profile 没有注册任何模型提供方时，「指定默认模型」不可勾选。后端是 `fork` 时，Agent 预设下拉框不可选并说明原因。

表单里的数字字段（输出 token 上限、深度上限）既可以填数字，也可以留空。校验错误和 Host 的拒绝原因显示在表单内部、「保存」按钮上方；保存成功的提示显示在页面顶部。

### 保存会发生什么

点「保存」后，Host 先用与加载时相同的规则校验整份配置。校验不通过时页面顶部显示「保存被拒绝」和原因，表单内容保留。校验通过时 Host 调用 DSH 的配置编辑器，编辑器把配置写进 profile 的 patch 文件并重载本插件行；重载后委派工具按新列表重新注册，新会话和已打开的会话都能看到，已经启动的子代理不受影响。

重载可能让「保存」这次请求的应答丢失。页面把"没收到应答"当作结果未知而不是失败：顶部先显示「没有收到保存的回应，正在核对配置是否已经写入…」，再读 6 次配置（间隔 700 毫秒），与刚提交的内容比对。一致就显示「已保存，插件已重载」；不一致就显示「没有收到保存结果…」并保留表单，让用户刷新后核对。

第一次读取配置失败时页面显示原因和「重试」按钮。读到 HTTP 404（插件行没有加载）时提示去「插件」页查看这一行的错误。

### 配置写在哪儿

设置页和 agent 工具都只通过配置编辑器写配置，不直接改文件。编辑器的规则（读自 `@deepseek-ai/dsh-config-editor` 源码）：

- 提交的配置与插件包自带的配置不同时，profile 的 `cordis.patch.yml` 里会多一行 `- id: custom-subagents`，`config` 是整份配置；
- 提交的配置与插件包自带的配置相同时，这一行被删掉。所以把配置改回原样后 patch 里不会留下覆盖；
- 覆盖存在期间，插件包里 `cordis.patch.yml` 的改动对本行不生效。要让 bundle 里的改动生效，先在设置页把配置改成和 bundle 一样，或者删掉 patch 里那一行。

内置委派工具的默认模型走另一条路。`subagent` 和 `subagent_fork` 是各 Agent 预设里的插件行（`@deepseek-ai/dsh-tool-subagent` 的实例），预设的插件列表由注册表装在一棵独立的内存 Loader 树里，配置编辑器够不到单行；能改的是顶层的预设行（`preset-standard`、`preset-ptc`、`preset-cordis`）。所以给某个预设里的内置工具设默认模型，写进 profile 的是该预设行的整份 `config`，包括它的全部插件列表。插件在保存时只改目标行的 `agentOptions`，其他行原样照抄，`!!js` 条件表达式保留。清除默认模型后，如果整份配置与内置的相同，这一行同样被删掉。

这是 DSH 的既定机制（Creator 模式覆盖预设也是这样），代价是覆盖存在期间 DSH 升级带来的内置列表变化不会自动合并进来。页面会检测这种情况（覆盖与内置列表除默认模型外不一致）并提供「重新套用」：以最新内置列表为底，只保留这里设过的默认模型。

profile 是 DSH 的用户配置目录，桌面版在 `C:\Users\<用户名>\.dsh\profiles\desktop`。

不想用页面时，也可以直接改本目录的 `cordis.patch.yml`，然后在「插件」页把本行停用再启用；或者在 profile 的 patch 文件里按行 id `custom-subagents` 手写覆盖。

### 定义字段

`definitions` 是一个列表，每项一条定义：

| 字段 | 必填 | 含义 |
|---|---|---|
| `toolName` | 是 | 模型看到的工具名。小写字母、数字、下划线，以字母开头，最长 64 个字符。不能与内置委派工具同名（见下文「保留的工具名」）。 |
| `description` | 是 | 父代理模型读到的工具描述：什么时候该派这个子代理、它返回什么。中英文都可以。插件会在后面追加一段固定说明（完成通知怎么送达、能否用 `send_message` 给子代理发后续消息）。 |
| `model` | 否 | 这类子代理默认使用的模型，由 provider（模型提供方）和 model（模型 id）组成，下文把这一对叫模型路线。两者必填；`reasoningEffort`（推理强度）和 `maxTokens`（输出 token 上限）可选。省略整个 `model` 时子代理沿用父代理当前的模型。 |
| `agentPreset` | 否 | 子代理启动时组合的 Agent 预设 id。预设要先在某个插件包（bundle）的 patch 里用 `@deepseek-ai/dsh-agent-preset` 行声明。只有 `spawn` 后端支持；`fork` 后端不能用。 |
| `maxDepth` | 否 | 这类委派的绝对深度上限，正整数；或者写字符串 `provider-managed`，把递归预算交给进程外后端。省略时读「插件 → Subagent」页的深度设置，初始值是 1。 |

顶层 `provider` 是所有定义共用的后端名，默认 `spawn`。

### agent 工具

页面上的读写各有一个对应的 agent 工具，走同一套 Host 函数：

- `custom_subagent_list`：返回当前的后端、定义列表、哪些工具已注册，可选的模型提供方和 Agent 预设，以及各预设里内置委派工具的默认模型和覆盖状态。
- `custom_subagent_save`：用一份完整的定义列表替换现有列表，省略的条目会被删除。因为会整体替换，必须传 `confirm: true`，否则直接报错、不写入。省略 `provider` 时沿用当前后端。
- `custom_subagent_builtin_save`：改某个预设里内置委派工具的默认模型。`action` 为 `set`（带 `rowId` 和 `agentOptions`）、`clear`（带 `rowId`）或 `resync`（以最新内置列表为底重新套用）。同样必须传 `confirm: true`。`presetEntryId` 和 `rowId` 从 `custom_subagent_list` 的 `builtin` 数组里取。

### 示例

本目录 `cordis.patch.yml` 自带一条定义：

```yaml
- insert:
    - id: custom-subagents
      name: '@local/dsh-custom-subagents'
      config:
        provider: spawn
        definitions:
          - toolName: code_reviewer
            description: >-
              Delegate a focused code review to a reviewer subagent. Give it a diff, a
              pull request, or a set of files and it reports bugs, regressions and
              style violations with file:line references. Use it for reviewing changes;
              it does not implement fixes.
            model:
              provider: magpie
              model: zhipu/glm-5.4
              reasoningEffort: high
```

安装后模型多出一个 `code_reviewer` 工具，参数和内置 `subagent` 相同：`description`（三到五个字的展示标签）、`prompt`（完整任务）、可选的 `name`（子代理名，同一父代理下唯一）。调用后立刻返回 `started subagent <名字>`；子代理跑完，运行时把完成通知发给父代理。

`model` 里的 provider 和 model id 要与 DSH 的 LLM 运行时注册的一致。设置页的下拉框列的就是注册过的提供方和它们公布的模型。provider `magpie` 下的 model `zhipu/glm-5.4` 是 2026-11-30 实测可用的一组。

## 设计

### 调用同一个委派服务

每个委派工具的执行只做一件事：调用 DSH subagent 服务的接口 `ctx.subagents.startActivation(...)`，启动一个子代理。参数与内置工具包 `@deepseek-ai/dsh-tool-subagent` 的调用一一对应：`provider`（后端名）、`label`（展示标签）、`name`（子代理名）、`prompt`（任务文本）、`parent`（父代理）、`agentOptions`（模型选项）、`agentPreset`（预设）、`maxDepth`（深度上限）、`signal`（取消信号）、`delivery: 'parent'`（结果投递给父代理）。容量计数、深度检查、完成通知、子代理会话持久化和冷恢复都由 DSH 的 subagent 服务负责，插件不另写一套。

### 配置了默认模型时先校验模型路线

工具执行前，插件用 DSH 的 LLM 服务接口 `ctx.llm.resolveCallConfig()` 把配置的 provider 和 model 解析一次，这个接口会校验模型调用配置。路线不存在时，这次调用直接报接口给出的错误，不会先创建一个子代理再在子代理里失败。父代理已经在用的模型可以沿用父代理的推理强度；换了模型而定义没写 `reasoningEffort` 时，由新模型取自己的默认强度。

这段校验只做诊断，不做授权。配置的默认模型不受「插件 → Subagent」页"模型自选路由"白名单的限制，这一点与内置工具一致：白名单只管模型在调用时临时改选路线。

### 系统提示里补一段指引

内置 `subagent` 工具会在系统提示里注册一段"并行派发、不要轮询、收齐结果再回答"的指引，但那段文字只列它自己的工具。插件因此在系统提示里内置工具用的那个排序位置（`TOOL_SUBAGENT`）再注册一段，只列本插件注册的、当前代理可见的工具，内容与内置那段一致。这段文字只随定义数量增长，每个工具占一个名字。

深度到达上限时，插件在运行时上下文里（与内置工具同一个排序位置 `SUBAGENT_DELEGATION`）告诉模型"不要再调这个工具，自己做完"，避免浪费一次注定被拒绝的调用。

### 后端注册后才注册工具，后端移除就注销

工具只在 `provider` 指名的后端已注册到 subagent 服务上时存在。插件监听 `subagent/provider-added` 和 `subagent/provider-removed` 两个事件：后端注册到服务上时注册全部工具，后端从服务上移除时全部注销。后端名写错时工具不会出现，插件日志里有一行提示。

### 加载时校验

插件加载时（`apply` 函数执行时）就把配置错误全部抛出来，行在「插件」页显示失败和原因，而不是等到第一次派发才报错。设置页和 `custom_subagent_save` 保存前跑同一套校验，所以写不进一份会让插件加载失败的配置。校验项：

- 未知字段、`toolName` 格式、重复或保留的工具名、空的 `description`；
- `model` 缺 provider 或 model，`reasoningEffort` 为空串，`maxTokens` 不是正整数；
- `maxDepth` 不是正整数也不是 `provider-managed`；
- 定义需要的能力后端不具备：配了 `model` 但后端不支持 `agentOptions`（给子代理指定模型），配了 `agentPreset` 但后端不支持独立预设（或继承了父对话），配了数字 `maxDepth` 但后端没有 `depthLimit`（执行深度上限）；
- 配了 `agentPreset` 但 profile 里没有预设服务。

`agentPreset` 指向的预设 id 不在加载时检查。内置工具也是这样：预设在派发那一刻解析，id 写错时那次调用返回错误。

### 保存走配置编辑器，页面与工具共用一组函数

页面通过 Host 路由 `custom-subagents` 读写，路由只接受页面所有者（owner）的 POST 请求，有三个动作：`state` 读状态，`models` 读某个提供方的模型列表，`save` 保存。两个 agent 工具和 `save` 动作调用同一个 `saveConfig`：先校验，再调用 `ctx.configEditor.edit()`。编辑器完成重载后这次调用才返回，所以页面在收到应答时看到的就是重载后的状态。

模型列表按提供方分开读、读到后缓存，不放进 `state`：读某个提供方的模型列表可能要访问远端接口，不能让一个慢的提供方拖住整页，也不能让它抹掉已经保存的模型 id。

### 内置工具的默认模型改在预设行上

内置的 `subagent` 和 `subagent_fork` 是 `@deepseek-ai/dsh-tool-subagent` 的两个实例，分别配 `provider: spawn` 和 `provider: fork`，每个预设的 `delegation` 组里各一份。它们的配置字段 `agentOptions` 就是要改的目标（见下文「调用同一个委派服务」）。Host 侧读法：在配置编辑器能寻址的顶层行里找 `@deepseek-ai/dsh-agent-preset` 的实例，递归遍历它 `config.plugins` 里每一行（包括 `cordis:group` 组里的），挑出 `name` 是 `@deepseek-ai/dsh-tool-subagent` 的；写法：用 `ctx.configEditor.edit()` 改那个预设行，在回调里只替换目标行的 `agentOptions`，其余行原样返回。

「已覆盖」是预设级的标记：覆盖写的是整份预设配置，所以同一预设里的两行会一起显示为已覆盖。「重新套用」的判断是比较覆盖与内置列表去掉 `agentOptions` 后是否还相同，不同就说明内置列表变过。

改预设行会让该预设重载。新开的会话用新配置，已经打开的会话沿用启动时的配置，这是 DSH 预设注册表的行为。

### 不引入 DSH 的包

`index.js` 没有 `import '@deepseek-ai/...'`。以目录链接（`link:`）方式装进 profile 的插件包，从自己目录出发解析不到 DSH 安装目录里的包；单独再装一份又会得到另一个模块实例，运行时按类身份判断的错误类型就对不上。插件只用 `ctx` 上的服务，工具定义用普通对象写，与仓库里其他插件的做法相同。因此本行没有 `Config` 模式（`Config` 是 DSH 用来校验插件配置格式的声明，基于校验库 Schemastery），DSH 自带的运行时检查工具 `cordis_inspect` 查本行的配置模式时显示 `absent`（没有模式），配置只能在设置页、agent 工具或 YAML 里改。

## 验证记录

### 2026-11-30：委派工具

DSH 0.2.3-alpha.2 桌面版，Windows，`desktop` profile。

- **安装与激活。** DSH 插件管理工具 `plugin_manager` 的 `install_bundle` 操作返回 `application: applied`（已生效），无 warning；「插件」列表里行 `include:custom-subagents` 的状态是 `active`（已激活）。
- **工具注册。** `cordis_inspect` 的 `Tool.listTools`（列出代理当前可调用的工具）对一个已打开的会话列出了 `code_reviewer`，描述和参数与上文字段表一致。之后又做了两次重组合（让 DSH 重新读一遍插件配置），工具始终只有一份，没有重复注册。
- **系统提示。** 插件注册的那段指引出现在同一个已打开会话的下一次请求里。插件行注册在 DSH 宿主进程这一层（Host），不在任何预设里，所以它注册的工具和提示段对已有会话也生效，不用新开会话。
- **端到端派发。** 让一个内置 `subagent` 子代理（`smoke-test`）调用 `code_reviewer`，工具返回 `started subagent smoke-test/agent-1`。审查员启动时带的模型选项是定义里的 provider `magpie`、model `zhipu/glm-5.4`、推理强度 `high`，预检通过；子代理实际请求使用的模型没有单独核对。审查员读了文件，把审查结果发给它的父代理，父代理随后收到完成通知 `Background subagent smoke-test/agent-1 finished and will do no further work unless you send it more.`。这一步为了绕开深度限制，临时给定义加了 `maxDepth: 2`（测试子代理本身在第 1 层，Host 的深度设置是 1），测完已删掉，现在的 `cordis.patch.yml` 不含 `maxDepth`。
- **配置校验。** 在 DSH 自带的 Node 下直接导入 `index.js`，跑了 12 组 `normalizeConfig`（插件里校验并整理配置的函数）用例：重复名、保留名、非法工具名、空描述、缺 provider 或 model、`maxDepth` 为 0、未知字段、空白的 provider、model、推理强度各自报出对应错误；合法配置被正确裁剪和保留。
- **审查员报的缺陷已修。** 它指出 `model` 里的 id 没做裁剪，`" "` 能通过校验。已改为裁剪后再判空，上面的用例覆盖了这一条。

### 2026-12-01：设置页与保存

同一环境。

- **静态检查。** 用 DSH 自带 Node 的 `--check`（只做语法检查）过了一遍 `index.js` 和 `client.js`。用桩替代 React 跑了一次 `client.js`：模块加载，向 `settings.section`（设置页导航的插槽，每个条目一页）注册了 `id: custom-subagents`、`order: 21`，首次渲染（加载态）没有抛错。这不是浏览器里的渲染验证。
- **Client 注册。** `plugin_manager set_plugin`（重新启用一次，让 DSH 重读本行）后，`cordis_inspect` 的 `Slots.listSubTree`（列出某个 Client 插槽的占用者）在 `settings.section` 的占用者里列出了 `custom-subagents`（order 21，active），排在 `agent-presets`（20）之后。
- **Host 工具。** `Tool.listTools` 列出了 `code_reviewer`、`custom_subagent_list`、`custom_subagent_save`。
- **保存路径（经 agent 工具）。** 让一个子代理按顺序调用：不带 `confirm` 的 `custom_subagent_save` 被拒绝，报错文字是 `custom_subagent_save replaces every definition; pass confirm: true`；带 `confirm: true` 保存"原有一条加一条 `smoke_tester`"成功，随后的 `custom_subagent_list` 列出了两条且都已注册，子代理自己的工具表里也出现了 `smoke_tester`；再保存回原来一条，随后的 `list` 与基线一致，`smoke_tester` 工具消失。两次保存后 profile 的 `cordis.patch.yml` 里没有留下 `custom-subagents` 行，因为还原后的配置与插件包自带配置相同。
- **子代理报的缺陷已修。** 第一次运行时 `custom_subagent_save` 返回的 `definitions` 是保存前的列表（它用的是重载前那份配置）。已改为返回刚保存的列表；第二次子代理运行确认保存结果里的 `definitions` 与提交的一致。返回值里的 `registered` 在新增工具时仍可能漏掉新工具，删除时则立即正确；之后加了一次事件循环让出再读取，这一处没有再跑子代理验证。以 `custom_subagent_list` 读到的为准。
- **UI/UX 评审。** 按规范让一个子代理做了一次只读的界面评审（没有浏览器，只能读源码）：无阻塞项，列了 17 条应改项和 17 条细节。已改的：后端下拉框改成选好后点「应用」再保存（原来每次改动都保存并重载，键盘翻选项就会触发）；表单控件改为包在各自的 `<label>` 里；三个下拉框对"存着但列表里没有的值"显示「（未找到）」而不是悄悄显示第一项；勾选「指定默认模型」后先显示「请选择模型…」，手动填写变成显式选项；编辑按打开时的工具名替换而不是按位置，表单打开期间禁用其他卡片的编辑和删除；删除加「取消」按钮并在其他操作时解除确认；删除后的提示改为「已删除 X」；未注册的状态标签改用错误色；`fork` 后端下禁用 Agent 预设并说明；读取失败给「重试」，404 提示去「插件」页；Host 错误信息去掉插件前缀；中英文案 72 个键一一对应。没有改的：原生 `<select>` 的弹出层在暗色主题下的样式、表单取消时对未保存内容做二次确认。
- **改后复核。** 两个文件 `--check` 通过；桩渲染通过；重载后 `settings.section` 里 `custom-subagents` 仍为 active，三个工具仍在。Host 路由的注册挪到了委派工具挂载之前，这样即使某条定义让后端拒绝挂载，设置页仍能读到配置并修正；这一条没有构造失败场景实跑。
- **页面首跑报 HTTP 405，已修。** 用户第一次打开设置页，导航项、标题、简介都正常，读配置回 405。原因：Host 侧注册路由时 `path` 写成了 `custom-subagents`，而 web 服务的 `exact` 路由按请求路径名原样查表，契约要求绝对路径名（源码注释 `Absolute pathname, no trailing slash.`），于是没有任何命名路由命中，请求落到静态文件服务器的回退席位，它对非 GET/HEAD 请求回 405。改为 `/custom-subagents` 后，在 shell 里不带登录态探测：`POST /custom-subagents` 回 401（要求登录，说明路由存在），与已验证可用的 `POST /mcp-settings` 一致；一个不存在的路径回 405 并带 `Allow: GET, HEAD`，正是修复前页面看到的那种应答。页面侧仍用相对路径 `custom-subagents` 发请求。页面对 404 和 405 都改成提示"页面联系不上插件的 Host 部分"。修复后用户截图确认：页面读出后端卡片（`spawn`、已注册）和 `code_reviewer` 卡片，编辑表单能打开。
- **下拉框展开层是白底，已修。** 用户截图里模型下拉框展开后的选项列表是白底深字，与暗色主题不符。原因是原生 `<select>` 的弹出层按浏览器配色渲染，没有跟随主题。改法：按 DSH 的暗色标记 `body[data-ds-dark-theme]` 在本页根元素上设 `color-scheme`（亮色 `light`、暗色 `dark`），`<option>` 的背景和文字改用 `--dsw-alias-bg-overlay` 与 `--dsw-alias-label-primary` 两个主题 token；收起态去掉原生外观，箭头用 `--dsw-alias-label-secondary` 画。这一处没有浏览器可看，改后的实际配色待用户确认。
- **页面交互逻辑用模拟器跑过。** 写了一个几十行的 hook 模拟器（展开函数组件、按树路径保存 hook 状态、按依赖数组决定 effect 是否重跑，`createElement` 像真实 React 一样把子节点写进 `props.children`），用桩 `fetch` 喂固定的状态和模型列表，按顺序模拟：读取配置 → 点「添加类型」（表单打开，其他卡片「编辑」禁用）→ 勾选「指定默认模型」（发出 `models` 请求，出现 4 个下拉框）→ 选模型（推理强度下拉出现「模型默认（high）」和两个档位）→ 填工具名和描述 → 点「保存」（请求体是追加了一条定义的完整列表，表单关闭，提示「已保存」）→ 删除两步确认（请求体是去掉该条的列表）。全程没有抛错。它验证的是组件逻辑和发给 Host 的内容，不是渲染效果。
- **内置工具的默认模型（经 agent 工具）。** 让一个子代理按顺序调用：`custom_subagent_list` 列出 6 行内置工具（`standard`、`ptc`、`cordis` 各有 `subagent` 和 `subagent_fork`），都没有覆盖；对 `standard` 预设的 `tool-subagent` 行执行 `set`（provider `magpie`、model `zhipu/glm-5.4`、推理强度 `high`），返回值和随后的 `list` 都显示该行带上了这份 `agentOptions`，`standard` 预设的两行都标为已覆盖，`drift` 为 false；执行 `clear` 后回到基线，覆盖标记消失；不带 `confirm` 的 `set` 被拒绝。随后读 profile 的 `cordis.patch.yml`：`set` 之后文件从 276 行变为 455 行，多出整段 `preset-standard` 覆盖，`tool-subagent` 行下有 `agentOptions`，`disabled: !!js process.platform === 'win32'` 这类条件表达式原样保留（文件里 5 处 `!!js`、0 处 `__jsExpr`）；`clear` 之后文件回到 276 行，没有留下 `preset-standard` 或 `custom-subagents` 行。
- **模拟器抓到的缺陷已修。** 清除内置默认模型的请求体原来写成 `{ action: 'builtin', …, action: 'clear' }`，两个 `action` 键互相覆盖，Host 会收到未知动作。改为用 `agentOptions: null` 表示清除。上面的子代理测试走的是 agent 工具路径，没有覆盖这一条；页面路径只在模拟器里验证过请求体。

没有验证的：

- 设置页在浏览器里的实际渲染：布局、明暗主题（尤其原生 `<select>` 的弹出层）、导航标签、表单交互、键盘操作。这次没有浏览器控制，页面需要登录态，shell 里拿不到。
- Host 路由 `/custom-subagents` 只验证到"路由存在且要求登录"（不带登录态探测回 401）。带登录态的读取与保存、页面所有者检查、"应答丢失后读回比对"这条路径没有实跑。保存逻辑只经 agent 工具验证过。
- 「插件」页上标题、描述、图标的实际渲染。
- `agentPreset`、`fork` 后端、`provider-managed` 和进程外后端这几条分支。代码路径按内置工具的用法写了，没有实跑。

## 已知限制

- **工具对本 profile 的所有预设可见。** 插件行注册在 DSH 宿主进程这一层（Host），注册的是全局工具，`standard`、`ptc`、`minimal`、`cordis` 四个预设的会话都能看到。这与仓库里 `dsh-git` 的行为相同。
- **不开放模型自选路线。** 定义里有默认模型就够了；需要让模型临时换模型时用内置 `subagent`。
- **预设要手写。** 插件不生成预设，`agentPreset` 只能引用已经声明的 id。写法：在插件包的 patch 里加一行 `@deepseek-ai/dsh-agent-preset`，它的 `config.plugins` 列表里放 `@deepseek-ai/dsh-persona` 行（人设）和各个工具行。
- **保存后配置钉在 profile 里。** 从设置页或 agent 工具保存过一份与插件包不同的配置后，插件包里 `cordis.patch.yml` 的改动对本行不再生效，直到保存的配置与插件包的相同（见上文「配置写在哪儿」）。
- **内置工具的默认模型以整份预设配置为代价。** 给某个预设里的 `subagent` 或 `subagent_fork` 设默认模型，会把该预设的全部插件列表写进 profile；DSH 升级改了内置列表时要在这个页面点一次「重新套用」。改动只对新会话生效。
- **保留的工具名。** `subagent`、`subagent_fork`、`list_subagent_models`、`send_message`、`interrupt_agent`、`list_agents`、`wait_agent`、`run_code`、`lead`、`custom_subagent_list`、`custom_subagent_save`、`custom_subagent_builtin_save` 不能用作 `toolName`，避免遮住内置委派工具和本插件的管理工具。
- **`maxDepth` 不接受 0。** 内置工具允许用 0 关闭委派；对一条定义来说 0 等于禁用，直接删掉这条定义更清楚。
