/**
 * Browser half of the Custom subagents bundle: the Settings → 自定义 subagent page.
 *
 * The page reads and writes the plugin's own row through the Host route
 * `custom-subagents`. It never edits profile files itself: the Host persists
 * through the harness config editor, which reloads the row. A reload can cut
 * the answer to a save, so after an unanswered save the page reads the state
 * back and compares it with what it meant to write.
 *
 * @module @local/dsh-custom-subagents/client
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-custom-subagents',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    /** Locale namespace owned by this bundle. */
    const NS = 'customSubagents'
    /**
     * Host route of the page, relative to the page URL. The Host registers it
     * as the absolute path `/custom-subagents`; a relative URL keeps working
     * when the GUI is served under a prefix.
     */
    const ROUTE = 'custom-subagents'
    /** Mirror of the Host rule for tool names. */
    const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/
    /** Tool names the Host refuses; mirrored so the form can explain early. */
    const RESERVED = ['subagent', 'subagent_fork', 'list_subagent_models', 'send_message', 'interrupt_agent', 'list_agents', 'wait_agent', 'run_code', 'lead', 'custom_subagent_list', 'custom_subagent_save', 'custom_subagent_builtin_save']
    /** Backends the page offers by name. */
    const KNOWN_PROVIDERS = ['spawn', 'fork']
    /** Select values with no stored meaning. */
    const PICK = '__pick__'
    const CUSTOM_MODEL = '__custom__'
    /** Reads of the state after an unanswered save, and the gap between them. */
    const CONFIRM_ATTEMPTS = 6
    const CONFIRM_GAP_MS = 700
    /** Ceiling on one request, so a lost answer surfaces as "unknown". */
    const REQUEST_TIMEOUT_MS = 15000
    /** Prefix the Host puts on its own error messages. */
    const HOST_PREFIX = /^custom-subagents:\s*/

    /** Model lists per provider the page has already read; failures are not cached. */
    const modelCache = new Map()

    const zh = {
      nav: '自定义 subagent',
      title: '自定义 subagent 类型',
      intro: 'DSH 内置的 subagent 工具只能靠工具名区分子代理。这里让每一类 subagent 成为一个独立的委派工具：描述决定模型什么时候派它，默认模型、Agent 预设和深度上限按类型配置。保存写入当前 profile 的配置并由插件立即重载，新会话和已打开的会话都能看到新工具；已经启动的子代理不受影响。',
      loading: '正在读取配置…',
      retry: '重试',
      empty: '还没有定义任何类型。',
      emptyHint: '添加一个类型后，模型会多出一个同名的委派工具。',
      add: '添加类型',
      edit: '编辑',
      remove: '删除',
      confirmRemove: '确认删除',
      cancel: '取消',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，插件已重载。',
      removed: '已删除 {name}，插件已重载。',
      savedProvider: '后端已切换，插件已重载。',
      confirming: '没有收到保存的回应，正在核对配置是否已经写入…',
      backendLabel: '子代理后端',
      backendHint: '所有类型共用。spawn 在进程内新开子代理；fork 让子代理继承父对话已完成的轮次，此时不能用 Agent 预设。选择后点「应用」，插件随即保存并重载。',
      backendMissing: '这个后端名当前没有注册，工具不会出现。',
      apply: '应用',
      applying: '应用中…',
      statusRegistered: '已注册',
      statusUnregistered: '未注册',
      inheritModel: '沿用父代理当前的模型',
      modelTitle: '默认模型',
      useModel: '指定默认模型',
      noProviders: '当前 profile 没有注册模型提供方，无法指定默认模型。',
      fieldToolName: '工具名',
      fieldToolNameHint: '小写字母、数字、下划线，以字母开头，最长 64 个字符；也是模型调用时用的名字。',
      fieldDescription: '描述',
      fieldDescriptionHint: '模型读这段文字来决定什么时候派这个子代理、它返回什么。写清用途和边界，中英文都可以。',
      fieldProvider: '模型提供方',
      optionPick: '请选择',
      optionMissing: '{value}（未找到）',
      fieldModel: '模型',
      fieldModelPick: '请选择模型…',
      fieldModelCustom: '手动填写模型 id',
      fieldModelPlaceholder: '例如 zhipu/glm-5.4',
      fieldEffort: '推理强度',
      fieldEffortDefault: '模型默认',
      fieldEffortDefaultNamed: '模型默认（{effort}）',
      fieldEffortHint: '选「模型默认」时由模型决定强度。',
      fieldMaxTokens: '输出 token 上限（可选）',
      fieldPreset: 'Agent 预设（可选）',
      fieldPresetNone: '不指定（沿用父代理的预设）',
      fieldPresetBroken: '{name}（加载失败）',
      fieldPresetFork: 'fork 后端不能用 Agent 预设。',
      fieldMaxDepth: '深度上限（可选）',
      fieldMaxDepthHint: '留空时沿用「插件 → Subagent」页的深度设置（初始为 1）；也可填 provider-managed。',
      loadingModels: '正在读取模型列表…',
      modelsFailed: '读取模型列表失败：{message}',
      modelsEmpty: '该提供方没有公布模型，请手动填写模型 id。',
      noReasoning: '这个模型不支持推理强度。',
      presetsFailed: '读取 Agent 预设列表失败：{message}',
      metaPreset: 'Agent 预设',
      metaMaxDepth: '深度上限',
      metaTokens: '{n} tok',
      errorToolName: '工具名只能包含小写字母、数字、下划线，以字母开头，最长 64 个字符。',
      errorReserved: '这个名字被内置工具占用了。',
      errorDuplicate: '已经有同名的类型。',
      errorDescription: '请填写描述。',
      errorModel: '请选择模型提供方和模型。',
      errorEffort: '所选模型不支持这个推理强度，请改选「模型默认」或其他档位。',
      errorPresetFork: 'fork 后端不能用 Agent 预设，请改为不指定。',
      errorMaxTokens: '输出 token 上限必须是正整数。',
      errorMaxDepth: '深度上限必须是正整数，或 provider-managed。',
      errorLoad: '读取配置失败：{message}',
      errorUnavailable: '页面联系不上插件的 Host 部分（HTTP {status}）。请到「插件」页查看「自定义 subagent」这一行是否已启用、有没有错误；如果这一行正常，把本页刷新一次。',
      errorSave: '保存被拒绝：{message}',
      errorUnknownOutcome: '没有收到保存结果，重读配置后也与提交的内容不一致。请刷新页面核对；当前表单内容已保留。',
      builtinTitle: '内置委派工具',
      builtinIntro: 'DSH 自带的 subagent 和 subagent_fork 也可以指定默认模型。它们是各 Agent 预设里的插件行，修改会覆盖该预设的整份插件列表（DSH 的既定机制），对新会话生效；已打开的会话沿用启动时的配置。清除默认模型后，若列表与内置的相同，覆盖会自动删除。',
      builtinUnavailable: '读取不到内置委派工具：{message}',
      builtinPreset: '预设 {preset}',
      builtinSetModel: '设置默认模型',
      builtinChangeModel: '修改默认模型',
      builtinClear: '清除',
      builtinOverridden: '已覆盖',
      builtinDrift: 'DSH 升级后这个预设的内置插件列表变了，当前覆盖基于旧列表。重新套用会以最新内置列表为底，只保留这里设置的默认模型。',
      builtinResync: '以最新内置列表为准重新套用',
      builtinSaved: '已保存 {tool} 的默认模型，对新会话生效。',
      builtinCleared: '已清除 {tool} 的默认模型。',
      builtinResynced: '已按最新内置列表重新套用，预设已重载。',
      builtinModelTitle: '{tool} 的默认模型',
    }

    const en = {
      nav: 'Custom subagents',
      title: 'Custom subagent types',
      intro: 'The built-in subagent tool tells subagents apart only by tool name. Here each kind of subagent becomes its own delegation tool: the description decides when the model delegates to it, and the default model, agent preset and depth cap are set per type. A save is written to the active profile and reloads the plugin at once; new and already-open sessions see the new tools, while children already running are unaffected.',
      loading: 'Reading configuration…',
      retry: 'Retry',
      empty: 'No types are defined yet.',
      emptyHint: 'Once you add one, the model gains a delegation tool with the same name.',
      add: 'Add type',
      edit: 'Edit',
      remove: 'Remove',
      confirmRemove: 'Confirm remove',
      cancel: 'Cancel',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved; the plugin reloaded.',
      removed: 'Removed {name}; the plugin reloaded.',
      savedProvider: 'Backend switched; the plugin reloaded.',
      confirming: 'No answer to the save yet; checking whether the configuration was written…',
      backendLabel: 'Subagent backend',
      backendHint: 'Shared by every type. spawn opens a fresh child in this process; fork seeds the child with the completed turns of the parent conversation and cannot use an agent preset. Choose, then press Apply; the plugin saves and reloads at once.',
      backendMissing: 'No backend is registered under this name, so the tools are absent.',
      apply: 'Apply',
      applying: 'Applying…',
      statusRegistered: 'Registered',
      statusUnregistered: 'Not registered',
      inheritModel: 'Inherit the parent agent\'s current model',
      modelTitle: 'Default model',
      useModel: 'Set a default model',
      noProviders: 'This profile registers no model provider, so a default model cannot be set.',
      fieldToolName: 'Tool name',
      fieldToolNameHint: 'Lower-case letters, digits and underscores, starting with a letter, up to 64 characters; also the name the model calls.',
      fieldDescription: 'Description',
      fieldDescriptionHint: 'The model reads this to decide when to delegate to the subagent and what it returns. State the purpose and its limits; any language works.',
      fieldProvider: 'Provider',
      optionPick: 'Pick one',
      optionMissing: '{value} (not found)',
      fieldModel: 'Model',
      fieldModelPick: 'Pick a model…',
      fieldModelCustom: 'Enter a model id by hand',
      fieldModelPlaceholder: 'For example zhipu/glm-5.4',
      fieldEffort: 'Reasoning effort',
      fieldEffortDefault: 'Model default',
      fieldEffortDefaultNamed: 'Model default ({effort})',
      fieldEffortHint: 'Choose "Model default" to let the model decide.',
      fieldMaxTokens: 'Output token cap (optional)',
      fieldPreset: 'Agent preset (optional)',
      fieldPresetNone: 'None (inherit the parent agent\'s preset)',
      fieldPresetBroken: '{name} (failed to load)',
      fieldPresetFork: 'The fork backend cannot use an agent preset.',
      fieldMaxDepth: 'Depth cap (optional)',
      fieldMaxDepthHint: 'Empty follows the depth setting on the Plugins → Subagent page (initially 1); provider-managed is also accepted.',
      loadingModels: 'Reading models…',
      modelsFailed: 'Could not read the model list: {message}',
      modelsEmpty: 'This provider advertises no models; enter a model id by hand.',
      noReasoning: 'This model has no reasoning efforts.',
      presetsFailed: 'Could not read the agent preset list: {message}',
      metaPreset: 'Agent preset',
      metaMaxDepth: 'Depth cap',
      metaTokens: '{n} tok',
      errorToolName: 'Use lower-case letters, digits and underscores only, starting with a letter, up to 64 characters.',
      errorReserved: 'A built-in tool already uses this name.',
      errorDuplicate: 'Another type already uses this name.',
      errorDescription: 'Enter a description.',
      errorModel: 'Pick both the provider and the model.',
      errorEffort: 'This model does not offer that reasoning effort; choose "Model default" or another level.',
      errorPresetFork: 'The fork backend cannot use an agent preset; set it to none.',
      errorMaxTokens: 'The output token cap must be a positive integer.',
      errorMaxDepth: 'The depth cap must be a positive integer or provider-managed.',
      errorLoad: 'Could not read the configuration: {message}',
      errorUnavailable: 'The page cannot reach the plugin\'s Host half (HTTP {status}). On the Plugins page, check that the "Custom subagents" row is enabled and has no error; if the row is fine, refresh this page.',
      errorSave: 'The save was rejected: {message}',
      errorUnknownOutcome: 'No answer to the save arrived, and reading the configuration back does not match what was submitted. Refresh the page to check; the form keeps its contents.',
      builtinTitle: 'Built-in delegation tools',
      builtinIntro: 'The shipped subagent and subagent_fork tools can get a default model too. They are plugin rows inside each Agent preset, so a change overrides that preset\'s whole plugin list (how DSH works), and new sessions use it while open sessions keep the configuration they started with. Clearing a default model removes the override again once the list equals the built-in one.',
      builtinUnavailable: 'Could not read the built-in delegation tools: {message}',
      builtinPreset: 'Preset {preset}',
      builtinSetModel: 'Set default model',
      builtinChangeModel: 'Change default model',
      builtinClear: 'Clear',
      builtinOverridden: 'Overridden',
      builtinDrift: 'A DSH upgrade changed this preset\'s built-in plugin list; the override still rests on the old one. Re-applying starts from the latest built-in list and keeps only the default models set here.',
      builtinResync: 'Re-apply onto the latest built-in list',
      builtinSaved: 'Saved the default model of {tool}; new sessions use it.',
      builtinCleared: 'Cleared the default model of {tool}.',
      builtinResynced: 'Re-applied onto the latest built-in list; the preset reloaded.',
      builtinModelTitle: 'Default model of {tool}',
    }

    const CSS = `
.csa-section{box-sizing:border-box;max-width:720px;display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary)}
.csa-title{margin:0;font-size:18px;font-weight:600}
.csa-intro{margin:0;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-tertiary)}
.csa-error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap}
.csa-ok{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-business-primary)}
.csa-card{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.csa-cardHead{display:flex;align-items:center;justify-content:space-between;gap:12px}
.csa-cardTitle{display:flex;align-items:center;gap:8px;min-width:0}
.csa-name{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:14px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.csa-state{flex:none;font-size:11px;line-height:16px;padding:2px 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary)}
.csa-state[data-tone=ok]{color:var(--dsw-alias-state-business-primary);border-color:currentColor}
.csa-state[data-tone=warn]{color:var(--dsw-alias-label-secondary)}
.csa-state[data-tone=error]{color:var(--dsw-alias-state-error-primary);border-color:currentColor}
.csa-desc{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.csa-meta{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.csa-meta code{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:11px}
.csa-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.csa-btn{box-sizing:border-box;height:30px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap}
.csa-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.csa-btn:disabled{opacity:.4;cursor:default}
.csa-btn.csa-primary{border-color:transparent;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.csa-btn.csa-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.csa-btn.csa-danger{color:var(--dsw-alias-state-error-primary)}
.csa-list{display:flex;flex-direction:column;gap:10px}
.csa-empty{padding:18px;border:.5px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl);color:var(--dsw-alias-label-tertiary);font-size:13px;text-align:center;display:flex;flex-direction:column;gap:4px}
.csa-form{display:flex;flex-direction:column;gap:12px;padding:16px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.csa-formHead{display:flex;align-items:baseline;justify-content:space-between;gap:10px}
.csa-formTitle{margin:0;font-size:14px;font-weight:600}
.csa-field{display:flex;flex-direction:column;gap:5px}
.csa-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.csa-hint{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.csa-input{box-sizing:border-box;width:100%;min-height:32px;padding:6px 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;outline:none}
.csa-input::placeholder{color:var(--dsw-alias-label-caption)}
.csa-input:focus{border-color:var(--dsw-alias-state-business-primary)}
.csa-input:focus-visible{box-shadow:0 0 0 2px var(--dsw-alias-interactive-bg-active)}
.csa-section{color-scheme:light}
body[data-ds-dark-theme] .csa-section{color-scheme:dark}
.csa-select{position:relative;display:block;min-width:0}
.csa-select>.csa-input{appearance:none;-webkit-appearance:none;padding-right:30px;cursor:pointer}
.csa-select>.csa-input::-ms-expand{display:none}
.csa-select::after{content:'';position:absolute;right:12px;top:50%;width:6px;height:6px;border-right:1.5px solid var(--dsw-alias-label-secondary);border-bottom:1.5px solid var(--dsw-alias-label-secondary);transform:translateY(-70%) rotate(45deg);pointer-events:none}
.csa-select:has(>.csa-input:disabled)::after{opacity:.4}
.csa-input:disabled{opacity:.5;cursor:default}
select.csa-input option{background-color:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary)}
.csa-mono{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:12px}
textarea.csa-input{min-height:72px;resize:vertical;line-height:18px}
.csa-row{display:flex;gap:10px;flex-wrap:wrap}
.csa-row>.csa-field{flex:1 1 200px;min-width:0}
.csa-formActions{display:flex;align-items:center;gap:8px;justify-content:flex-end}
.csa-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-primary);cursor:pointer}
.csa-check input{flex:none;accent-color:var(--dsw-alias-state-business-primary)}
.csa-fieldset{display:flex;flex-direction:column;gap:10px;margin:0;padding:12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md)}
.csa-legend{padding:0 4px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.csa-builtinRow{flex-wrap:wrap;gap:6px 10px}
.csa-builtinRow>.csa-actions{margin-left:auto}
`

    /** Translator bound to the bundle namespace; set when the Client half applies. */
    let translate = (key) => key

    /** Readable message of an unknown thrown value. */
    function messageOf(reason) {
      if (reason !== null && typeof reason === 'object' && typeof reason.message === 'string') return reason.message
      return String(reason)
    }

    /** A Host message without its plugin prefix, for display. */
    function displayMessage(message) {
      return String(message).replace(HOST_PREFIX, '')
    }

    /**
     * Post one request to the Host route.
     * @param {object} body Request payload.
     * @returns {Promise<object>} Response payload with `ok: true`.
     * @throws {{kind: 'rejected'|'unknown', message: string, status?: number}} `rejected`
     *   when the Host answered with an error, `unknown` when no usable answer came.
     */
    async function post(body) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      let response
      try {
        response = await fetch(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
      } catch (reason) {
        throw { kind: 'unknown', message: messageOf(reason) }
      } finally {
        clearTimeout(timer)
      }
      const payload = await response.json().catch(() => null)
      if (response.ok && payload?.ok === true) return payload
      if (payload !== null && typeof payload === 'object' && typeof payload.error === 'string') {
        throw { kind: 'rejected', message: displayMessage(payload.error), status: response.status }
      }
      throw { kind: response.status >= 500 ? 'unknown' : 'rejected', message: `HTTP ${response.status}`, status: response.status }
    }

    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    /**
     * One definition as the Host normalizes it, for comparing a submitted
     * config with the state read back.
     * @param {object} definition Raw definition.
     * @returns {string} Canonical JSON.
     */
    function canonical(definition) {
      const raw = definition.model
      const model = raw === undefined || raw === null ? undefined : {
        provider: String(raw.provider ?? '').trim(),
        model: String(raw.model ?? '').trim(),
        ...(String(raw.reasoningEffort ?? '').trim() === '' ? {} : { reasoningEffort: String(raw.reasoningEffort).trim() }),
        ...(raw.maxTokens === undefined || raw.maxTokens === null || raw.maxTokens === '' ? {} : { maxTokens: Number(raw.maxTokens) }),
      }
      return JSON.stringify({
        toolName: String(definition.toolName ?? '').trim(),
        description: String(definition.description ?? '').trim(),
        model: model === undefined ? null : model,
        agentPreset: String(definition.agentPreset ?? '').trim() || null,
        maxDepth: definition.maxDepth === undefined || definition.maxDepth === null || definition.maxDepth === ''
          ? null
          : definition.maxDepth === 'provider-managed' ? 'provider-managed' : Number(definition.maxDepth),
      })
    }

    /**
     * Whether a read-back state carries exactly the submitted config.
     * @param {object} state State payload from the Host.
     * @param {object} next Submitted `{ provider, definitions }`.
     * @returns {boolean} True when both match.
     */
    function sameConfig(state, next) {
      if (state.provider !== String(next.provider).trim()) return false
      if (state.definitions.length !== next.definitions.length) return false
      return state.definitions.every((definition, index) => canonical(definition) === canonical(next.definitions[index]))
    }

    /**
     * After an unanswered write, read the state back a few times and check it.
     * @param {(state: object) => boolean} verify Whether a read-back state carries the change.
     * @returns {Promise<boolean>} True once the Host reports the change.
     */
    async function confirmSaved(verify) {
      for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt += 1) {
        try {
          const state = await post({ action: 'state' })
          if (verify(state)) return true
        } catch {
          // The row may still be reloading; try again.
        }
        await delay(CONFIRM_GAP_MS)
      }
      return false
    }

    /** A blank draft for a new definition. */
    function emptyDraft(defaultProvider) {
      return {
        original: null,
        toolName: '',
        description: '',
        useModel: false,
        provider: defaultProvider ?? '',
        model: '',
        customModel: false,
        effort: '',
        maxTokens: '',
        agentPreset: '',
        maxDepth: '',
      }
    }

    /**
     * A draft seeded from one stored definition.
     * @param {object} definition Stored definition.
     * @param {string} defaultProvider Provider to preselect when the definition has no model.
     */
    function draftOf(definition, defaultProvider) {
      const model = definition.model
      return {
        original: definition.toolName,
        toolName: definition.toolName,
        description: definition.description,
        useModel: model !== undefined && model !== null,
        provider: model?.provider ?? defaultProvider ?? '',
        model: model?.model ?? '',
        customModel: false,
        effort: model?.reasoningEffort ?? '',
        maxTokens: model?.maxTokens === undefined || model?.maxTokens === null ? '' : String(model.maxTokens),
        agentPreset: definition.agentPreset ?? '',
        maxDepth: definition.maxDepth === undefined || definition.maxDepth === null ? '' : String(definition.maxDepth),
      }
    }

    /**
     * The stored definition a draft stands for.
     * @param {object} draft Form contents.
     * @returns {object} Raw definition.
     */
    function definitionFromDraft(draft) {
      const definition = { toolName: draft.toolName.trim(), description: draft.description.trim() }
      if (draft.useModel) {
        definition.model = {
          provider: draft.provider.trim(),
          model: draft.model.trim(),
          ...(draft.effort === '' ? {} : { reasoningEffort: draft.effort.trim() }),
          ...(draft.maxTokens.trim() === '' ? {} : { maxTokens: Number(draft.maxTokens.trim()) }),
        }
      }
      if (draft.agentPreset !== '') definition.agentPreset = draft.agentPreset
      if (draft.maxDepth.trim() !== '') {
        definition.maxDepth = draft.maxDepth.trim() === 'provider-managed' ? 'provider-managed' : Number(draft.maxDepth.trim())
      }
      return definition
    }

    /**
     * A draft for one built-in tool's default model.
     * @param {object} row A `builtin` row of the state.
     * @param {string} defaultProvider Provider to preselect when the row has no default model.
     */
    function modelDraftOf(row, defaultProvider) {
      const options = row.agentOptions
      return {
        presetEntryId: row.presetEntryId,
        rowId: row.rowId,
        toolName: row.toolName,
        provider: options?.provider ?? defaultProvider ?? '',
        model: options?.model ?? '',
        customModel: false,
        effort: options?.reasoningEffort ?? '',
        maxTokens: options?.maxTokens === undefined || options?.maxTokens === null ? '' : String(options.maxTokens),
      }
    }

    /**
     * The `agentOptions` a model draft stands for.
     * @param {object} draft Model draft.
     * @returns {object} Clean options.
     */
    function agentOptionsOfDraft(draft) {
      return {
        provider: draft.provider.trim(),
        model: draft.model.trim(),
        ...(draft.effort === '' ? {} : { reasoningEffort: draft.effort.trim() }),
        ...(draft.maxTokens.trim() === '' ? {} : { maxTokens: Number(draft.maxTokens.trim()) }),
      }
    }

    /**
     * Canonical JSON of `agentOptions` (or `null`), for read-back comparison.
     * @param {object|null} options Raw options.
     * @returns {string} Canonical JSON.
     */
    function canonicalOptions(options) {
      if (options === null || options === undefined) return 'null'
      return JSON.stringify({
        provider: String(options.provider ?? '').trim(),
        model: String(options.model ?? '').trim(),
        reasoningEffort: String(options.reasoningEffort ?? '').trim() || null,
        maxTokens: options.maxTokens === undefined || options.maxTokens === null || options.maxTokens === '' ? null : Number(options.maxTokens),
      })
    }

    /**
     * A labelled field: one control wrapped in its label, so clicking the label
     * focuses the control and screen readers announce its name.
     * @param {object} props
     * @param {string} props.label Field label.
     * @param {string} [props.hint] Help text under the control.
     * @param {string} [props.error] Error text under the control.
     * @param {import('react').ReactNode} props.children The control.
     */
    function Field({ label, hint, error, children }) {
      return h('label', { className: 'csa-field' },
        h('span', { className: 'csa-label' }, label),
        children,
        error ? h('span', { className: 'csa-error', role: 'status' }, error) : null,
        hint ? h('span', { className: 'csa-hint' }, hint) : null)
    }

    /**
     * A `<select>` that keeps showing a stored value missing from its options.
     * @param {object} props
     * @param {string} props.value Stored value.
     * @param {{id: string, name: string}[]} props.options Known options.
     * @param {string} props.missing Label for a value outside `options`.
     * @param {import('react').ReactNode} [props.children] Leading options, such as "pick one".
     * @param {object} props.rest Other props for the select.
     */
    function Select({ value, options, missing, children, ...rest }) {
      const known = options.some((option) => option.id === value)
      return h('span', { className: 'csa-select' },
        h('select', { className: 'csa-input', value, ...rest },
          children,
          options.map((option) => h('option', { key: option.id, value: option.id }, option.name)),
          known || value === '' ? null : h('option', { value }, missing)))
    }

    /**
     * Model fields of the form: provider, model, effort and token cap.
     * @param {object} props
     * @param {object} props.draft Form contents.
     * @param {Function} props.change Field setter.
     * @param {object} props.state Settings state.
     * @param {boolean} props.disabled While a save runs.
     * @param {Function} props.t Translator.
     */
    function ModelFields({ draft, change, state, disabled, t }) {
      const [modelState, setModelState] = useState(() => modelCache.get(draft.provider) ?? null)
      const [loading, setLoading] = useState(false)
      const [loadError, setLoadError] = useState(null)

      useEffect(() => {
        const providerId = draft.provider
        setLoadError(null)
        if (providerId === '') {
          setModelState(null)
          return undefined
        }
        const cached = modelCache.get(providerId)
        if (cached !== undefined) {
          setModelState(cached)
          return undefined
        }
        let live = true
        setLoading(true)
        post({ action: 'models', provider: providerId })
          .then((payload) => {
            const entry = { models: payload.models }
            modelCache.set(providerId, entry)
            if (live) setModelState(entry)
          })
          .catch((reason) => {
            if (live) {
              setModelState(null)
              setLoadError(messageOf(reason))
            }
          })
          .finally(() => {
            if (live) setLoading(false)
          })
        return () => {
          live = false
        }
      }, [draft.provider])

      const rows = modelState?.models ?? []
      const modelId = draft.model.trim()
      const row = rows.find((candidate) => candidate.id === modelId)
      // A stored id the provider no longer lists is edited as free text.
      const custom = draft.customModel || (modelState !== null && !loading && modelId !== '' && row === undefined)
      const efforts = row?.efforts ?? []

      const pickModel = (value) => {
        if (value === CUSTOM_MODEL) change({ customModel: true, effort: '' })
        else change({ model: value, customModel: false, effort: '' })
      }

      const effortControl = (() => {
        if (modelId === '') return null
        if (row?.reasoning === false) return h('p', { className: 'csa-hint' }, t('noReasoning'))
        if (efforts.length > 0) {
          return h(Select, {
            value: draft.effort,
            options: [{ id: '', name: row.defaultEffort === undefined ? t('fieldEffortDefault') : t('fieldEffortDefaultNamed', { effort: row.defaultEffort }) },
              ...efforts.map((effort) => ({ id: effort.id, name: effort.name ?? effort.id }))],
            missing: t('optionMissing', { value: draft.effort }),
            disabled,
            onChange: (event) => change({ effort: event.target.value }),
          })
        }
        return h('input', {
          className: 'csa-input csa-mono',
          type: 'text',
          value: draft.effort,
          disabled,
          spellCheck: false,
          autoComplete: 'off',
          placeholder: 'high',
          onChange: (event) => change({ effort: event.target.value }),
        })
      })()

      return h('fieldset', { className: 'csa-fieldset', disabled },
        h('legend', { className: 'csa-legend' }, t('modelTitle')),
        h('div', { className: 'csa-row' },
          h(Field, { label: t('fieldProvider') },
            h(Select, {
              value: draft.provider,
              options: state.providers.map((provider) => ({ id: provider.id, name: `${provider.name} (${provider.id})` })),
              missing: t('optionMissing', { value: draft.provider }),
              disabled,
              onChange: (event) => change({ provider: event.target.value }),
            },
              h('option', { value: '' }, state.providers.length === 0 ? t('noProviders') : t('optionPick')))),
          h('div', { className: 'csa-field' },
            h('label', { className: 'csa-label', htmlFor: 'csa-model' }, t('fieldModel')),
            h(Select, {
              id: 'csa-model',
              className: 'csa-input csa-mono',
              value: custom ? CUSTOM_MODEL : modelId,
              options: [
                ...rows.map((candidate) => ({ id: candidate.id, name: `${candidate.name} (${candidate.id})` })),
                { id: CUSTOM_MODEL, name: t('fieldModelCustom') },
              ],
              missing: t('optionMissing', { value: modelId }),
              disabled: disabled || loading || draft.provider === '',
              onChange: (event) => pickModel(event.target.value),
            },
              h('option', { value: '' }, loading ? t('loadingModels') : t('fieldModelPick'))),
            custom
              ? h('input', {
                  className: 'csa-input csa-mono',
                  type: 'text',
                  'aria-label': t('fieldModelCustom'),
                  value: draft.model,
                  disabled,
                  spellCheck: false,
                  autoComplete: 'off',
                  placeholder: t('fieldModelPlaceholder'),
                  onChange: (event) => change({ model: event.target.value }),
                })
              : null,
            loadError === null ? null : h('span', { className: 'csa-error', role: 'status' }, t('modelsFailed', { message: loadError })),
            loadError === null && !loading && modelState !== null && rows.length === 0
              ? h('span', { className: 'csa-hint' }, t('modelsEmpty'))
              : null,
            row?.effortError === undefined ? null : h('span', { className: 'csa-error', role: 'status' }, t('modelsFailed', { message: row.effortError })))),
        effortControl === null ? null : h('div', { className: 'csa-row' },
          h(Field, { label: t('fieldEffort'), hint: row?.reasoning === false ? undefined : t('fieldEffortHint') }, effortControl),
          h(Field, { label: t('fieldMaxTokens') },
            h('input', {
              className: 'csa-input csa-mono',
              type: 'number',
              min: '1',
              step: '1',
              value: draft.maxTokens,
              disabled,
              onChange: (event) => change({ maxTokens: event.target.value }),
            }))))
    }

    /**
     * The add/edit form.
     * @param {object} props
     * @param {object} props.draft Form contents.
     * @param {Function} props.change Field setter.
     * @param {object} props.state Settings state.
     * @param {boolean} props.busy While a save runs.
     * @param {string|null} props.error Validation or rejection message.
     * @param {Function} props.onSave Submit the form.
     * @param {Function} props.onCancel Close the form.
     * @param {Function} props.t Translator.
     */
    function DefinitionForm({ draft, change, state, busy, error, onSave, onCancel, t }) {
      const defaultProvider = state.providers[0]?.id
      const presets = state.presets ?? []
      const fork = state.provider === 'fork'
      return h('div', { className: 'csa-form', role: 'form', 'aria-label': draft.original === null ? t('add') : `${t('edit')} ${draft.original}` },
        h('div', { className: 'csa-formHead' },
          h('h3', { className: 'csa-formTitle' }, draft.original === null ? t('add') : `${t('edit')} · ${draft.original}`)),
        h(Field, { label: t('fieldToolName'), hint: t('fieldToolNameHint') },
          h('input', {
            className: 'csa-input csa-mono',
            type: 'text',
            value: draft.toolName,
            disabled: busy,
            spellCheck: false,
            autoComplete: 'off',
            onChange: (event) => change({ toolName: event.target.value }),
          })),
        h(Field, { label: t('fieldDescription'), hint: t('fieldDescriptionHint') },
          h('textarea', {
            className: 'csa-input',
            value: draft.description,
            disabled: busy,
            onChange: (event) => change({ description: event.target.value }),
          })),
        h('div', { className: 'csa-field' },
          h('label', { className: 'csa-check' },
            h('input', {
              type: 'checkbox',
              checked: draft.useModel,
              disabled: busy || state.providers.length === 0,
              onChange: (event) => change({
                useModel: event.target.checked,
                ...(event.target.checked && draft.provider === '' ? { provider: defaultProvider ?? '' } : {}),
              }),
            }),
            h('span', null, t('useModel'))),
          state.providers.length === 0 ? h('span', { className: 'csa-hint' }, t('noProviders')) : null),
        draft.useModel
          ? h(ModelFields, { draft, change, state, disabled: busy, t })
          : h('p', { className: 'csa-hint' }, t('inheritModel')),
        h('div', { className: 'csa-row' },
          h(Field, { label: t('fieldPreset'), hint: fork ? t('fieldPresetFork') : undefined },
            h(Select, {
              value: draft.agentPreset,
              options: presets.map((preset) => ({
                id: preset.id,
                name: preset.name === undefined ? preset.id : preset.broken ? t('fieldPresetBroken', { name: preset.name }) : `${preset.name} (${preset.id})`,
              })),
              missing: t('optionMissing', { value: draft.agentPreset }),
              disabled: busy || fork,
              onChange: (event) => change({ agentPreset: event.target.value }),
            },
              h('option', { value: '' }, t('fieldPresetNone')))),
          h(Field, { label: t('fieldMaxDepth'), hint: t('fieldMaxDepthHint') },
            h('input', {
              className: 'csa-input csa-mono',
              type: 'text',
              value: draft.maxDepth,
              disabled: busy,
              spellCheck: false,
              autoComplete: 'off',
              onChange: (event) => change({ maxDepth: event.target.value }),
            }))),
        state.presetsError === undefined ? null : h('p', { className: 'csa-error', role: 'status' }, t('presetsFailed', { message: state.presetsError })),
        error === null ? null : h('p', { className: 'csa-error', role: 'alert' }, error),
        h('div', { className: 'csa-formActions' },
          h('button', { type: 'button', className: 'csa-btn', disabled: busy, onClick: onCancel }, t('cancel')),
          h('button', { type: 'button', className: 'csa-btn csa-primary', disabled: busy, onClick: onSave },
            busy ? t('saving') : t('save'))))
    }

    /**
     * The built-in delegation tools of every Agent preset, each with its
     * default model, the preset's override state, and an inline model form.
     * @param {object} props
     * @param {object} props.state Settings state.
     * @param {boolean} props.busy While a save runs.
     * @param {boolean} props.locked While another form is open.
     * @param {object|null} props.draft Model draft being edited, or null.
     * @param {string|null} props.error Validation or rejection message for the form.
     * @param {Function} props.change Model draft setter.
     * @param {Function} props.onEdit
     * @param {Function} props.onClear
     * @param {Function} props.onResync
     * @param {Function} props.onSave
     * @param {Function} props.onCancel
     * @param {Function} props.t Translator.
     */
    function BuiltinCard({ state, busy, locked, draft, error, change, onEdit, onClear, onResync, onSave, onCancel, t }) {
      const rows = state.builtin ?? []
      const presets = []
      for (const row of rows) if (!presets.includes(row.preset)) presets.push(row.preset)
      const modelText = (options) => `${options.provider}/${options.model}${options.reasoningEffort === undefined ? '' : ` · ${options.reasoningEffort}`}`
      return h('div', { className: 'csa-card' },
        h('div', { className: 'csa-cardHead' },
          h('h3', { className: 'csa-formTitle' }, t('builtinTitle')),
          rows.some((row) => row.overridden)
            ? h('span', { className: 'csa-state', 'data-tone': 'warn' }, t('builtinOverridden'))
            : null),
        h('p', { className: 'csa-hint' }, t('builtinIntro')),
        state.builtinUnavailable !== undefined
          ? h('p', { className: 'csa-error', role: 'status' }, t('builtinUnavailable', { message: state.builtinUnavailable }))
          : null,
        state.builtinUnavailable === undefined && rows.length === 0
          ? h('p', { className: 'csa-hint' }, t('modelsEmpty'))
          : null,
        presets.map((preset) => {
          const presetRows = rows.filter((row) => row.preset === preset)
          const drift = presetRows.some((row) => row.drift)
          return h('div', { key: preset, className: 'csa-field' },
            h('span', { className: 'csa-label' }, t('builtinPreset', { preset })),
            presetRows.map((row) => h('div', { key: row.rowId, className: 'csa-actions csa-builtinRow' },
              h('code', { className: 'csa-mono' }, row.toolName),
              h('span', { className: 'csa-hint' }, `(${row.provider})`),
              h('span', { className: 'csa-meta' },
                row.agentOptions === null ? t('inheritModel') : h('code', null, modelText(row.agentOptions))),
              h('div', { className: 'csa-actions' },
                h('button', {
                  type: 'button',
                  className: 'csa-btn',
                  disabled: locked || busy,
                  onClick: () => onEdit(row),
                }, row.agentOptions === null ? t('builtinSetModel') : t('builtinChangeModel')),
                row.agentOptions === null
                  ? null
                  : h('button', { type: 'button', className: 'csa-btn csa-danger', disabled: locked || busy, onClick: () => onClear(row) }, t('builtinClear'))))),
            drift
              ? h('div', { className: 'csa-field' },
                  h('p', { className: 'csa-error', role: 'status' }, t('builtinDrift')),
                  h('div', { className: 'csa-actions' },
                    h('button', { type: 'button', className: 'csa-btn', disabled: locked || busy, onClick: () => onResync(presetRows[0]) }, t('builtinResync'))))
              : null)
        }),
        draft === null
          ? null
          : h('div', { className: 'csa-form', role: 'form', 'aria-label': t('builtinModelTitle', { tool: draft.toolName }) },
              h('div', { className: 'csa-formHead' },
                h('h3', { className: 'csa-formTitle' }, t('builtinModelTitle', { tool: draft.toolName }))),
              h(ModelFields, { draft, change, state, disabled: busy, t }),
              error === null ? null : h('p', { className: 'csa-error', role: 'alert' }, error),
              h('div', { className: 'csa-formActions' },
                h('button', { type: 'button', className: 'csa-btn', disabled: busy, onClick: onCancel }, t('cancel')),
                h('button', { type: 'button', className: 'csa-btn csa-primary', disabled: busy, onClick: onSave },
                  busy ? t('saving') : t('save')))))
    }

    /**
     * One stored type.
     * @param {object} props
     * @param {object} props.definition Stored definition.
     * @param {boolean} props.registered Whether the delegation tool is live.
     * @param {boolean} props.locked While a form or a save is open.
     * @param {boolean} props.armed Delete needs a second click.
     * @param {Function} props.onEdit
     * @param {Function} props.onRemove
     * @param {Function} props.onArm
     * @param {Function} props.onDisarm
     * @param {Function} props.t Translator.
     */
    function TypeCard({ definition, registered, locked, armed, onEdit, onRemove, onArm, onDisarm, t }) {
      const model = definition.model
      const chip = registered
        ? h('span', { className: 'csa-state', 'data-tone': 'ok' }, t('statusRegistered'))
        : h('span', { className: 'csa-state', 'data-tone': 'error' }, t('statusUnregistered'))
      return h('article', { key: definition.toolName, className: 'csa-card' },
        h('div', { className: 'csa-cardHead' },
          h('div', { className: 'csa-cardTitle' }, h('span', { className: 'csa-name' }, definition.toolName), chip),
          h('div', { className: 'csa-actions' },
            h('button', { type: 'button', className: 'csa-btn', disabled: locked, onClick: onEdit }, t('edit')),
            armed
              ? [
                  h('button', {
                    key: 'confirm',
                    type: 'button',
                    className: 'csa-btn csa-danger',
                    disabled: locked,
                    'aria-label': `${t('confirmRemove')} ${definition.toolName}`,
                    onClick: onRemove,
                  }, t('confirmRemove')),
                  h('button', { key: 'cancel', type: 'button', className: 'csa-btn', disabled: locked, onClick: onDisarm }, t('cancel')),
                ]
              : h('button', { type: 'button', className: 'csa-btn', disabled: locked, onClick: onArm }, t('remove')))),
        h('p', { className: 'csa-desc', title: definition.description }, definition.description),
        h('div', { className: 'csa-meta' },
          h('span', null, model === undefined
            ? t('inheritModel')
            : h('code', null, `${model.provider}/${model.model}${model.reasoningEffort === undefined ? '' : ` · ${model.reasoningEffort}`}${model.maxTokens === undefined ? '' : ` · ${t('metaTokens', { n: model.maxTokens })}`}`)),
          definition.agentPreset === undefined ? null : h('span', null, `${t('metaPreset')}: `, h('code', null, definition.agentPreset)),
          definition.maxDepth === undefined ? null : h('span', null, `${t('metaMaxDepth')}: `, h('code', null, String(definition.maxDepth)))))
    }

    /**
     * The Settings page body.
     * @param {object} [props]
     * @param {Function} [props.t] Translator the shell passes, when it does.
     */
    function SubagentsSection(props) {
      const t = typeof props?.t === 'function' ? props.t : translate
      const [state, setState] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState(false)
      const [confirmName, setConfirmName] = useState(null)
      const [backendDraft, setBackendDraft] = useState(null)
      const [builtinDraft, setBuiltinDraft] = useState(null)

      const load = useCallback(async () => {
        setLoading(true)
        try {
          const next = await post({ action: 'state' })
          setState(next)
          setBackendDraft(next.provider)
          setError(null)
        } catch (reason) {
          // 404: the row is not loaded. 405: no route of ours answered, so the
          // static fallback did. Both mean the page cannot reach its Host half.
          setError(reason.status === 404 || reason.status === 405
            ? t('errorUnavailable', { status: reason.status })
            : t('errorLoad', { message: reason.message }))
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      const change = (patch) => setDraft((current) => current === null ? current : { ...current, ...patch })
      const changeBuiltin = (patch) => setBuiltinDraft((current) => current === null ? current : { ...current, ...patch })
      const resetIntent = () => {
        setError(null)
        setNotice(null)
        setConfirmName(null)
      }
      const closeForms = () => {
        setDraft(null)
        setBuiltinDraft(null)
        setConfirmName(null)
      }

      /**
       * Submit one write request; on a lost answer, confirm by reading back.
       * @param {object} request The route request body.
       * @param {(state: object) => boolean} verify Whether a read-back state carries the change.
       * @param {string} successKey Locale key of the success notice.
       * @param {object} [params] Notice parameters.
       */
      const persist = async (request, verify, successKey, params = {}) => {
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          await post(request)
          setNotice(t(successKey, params))
          closeForms()
          await load()
        } catch (reason) {
          if (reason.kind === 'rejected') {
            setError(t('errorSave', { message: reason.message }))
            return
          }
          setNotice(t('confirming'))
          if (await confirmSaved(verify)) {
            setNotice(t(successKey, params))
            closeForms()
            await load()
            return
          }
          setNotice(null)
          setError(t('errorUnknownOutcome'))
        } finally {
          setBusy(false)
        }
      }

      /** Validate the form and replace or append its definition. */
      const submit = () => {
        if (draft === null || busy || state === null) return
        const toolName = draft.toolName.trim()
        if (!TOOL_NAME.test(toolName)) return setError(t('errorToolName'))
        if (RESERVED.includes(toolName)) return setError(t('errorReserved'))
        if (state.definitions.some((definition) => definition.toolName === toolName && definition.toolName !== draft.original)) {
          return setError(t('errorDuplicate'))
        }
        if (draft.description.trim() === '') return setError(t('errorDescription'))
        if (draft.useModel && (draft.provider === '' || draft.model.trim() === '')) return setError(t('errorModel'))
        if (draft.useModel && draft.maxTokens.trim() !== '' && (!Number.isSafeInteger(Number(draft.maxTokens)) || Number(draft.maxTokens) < 1)) {
          return setError(t('errorMaxTokens'))
        }
        if (draft.maxDepth.trim() !== '' && draft.maxDepth.trim() !== 'provider-managed'
          && (!Number.isSafeInteger(Number(draft.maxDepth)) || Number(draft.maxDepth) < 1)) {
          return setError(t('errorMaxDepth'))
        }
        if (state.provider === 'fork' && draft.agentPreset !== '') return setError(t('errorPresetFork'))
        const definition = definitionFromDraft(draft)
        // Replace by the name the draft was opened with: another card may have
        // been removed since, which shifts positions.
        const definitions = state.definitions.filter((candidate) => candidate.toolName !== draft.original)
        definitions.push(definition)
        const next = { provider: state.provider, definitions }
        void persist({ action: 'save', ...next }, (read) => sameConfig(read, next), 'saved')
      }

      const remove = (definition) => {
        const next = {
          provider: state.provider,
          definitions: state.definitions.filter((candidate) => candidate.toolName !== definition.toolName),
        }
        void persist({ action: 'save', ...next }, (read) => sameConfig(read, next), 'removed', { name: definition.toolName })
      }

      const applyBackend = () => {
        if (backendDraft === null || state === null || backendDraft === state.provider) return
        const next = { provider: backendDraft, definitions: state.definitions }
        void persist({ action: 'save', ...next }, (read) => sameConfig(read, next), 'savedProvider')
      }

      /** Whether a read-back state carries the given default model for one built-in row. */
      const builtinCarries = (key, options) => (read) => (read.builtin ?? []).some((row) => row.presetEntryId === key.presetEntryId
        && row.rowId === key.rowId && canonicalOptions(row.agentOptions) === canonicalOptions(options))

      const saveBuiltinModel = () => {
        if (builtinDraft === null || busy || state === null) return
        if (builtinDraft.provider === '' || builtinDraft.model.trim() === '') return setError(t('errorModel'))
        if (builtinDraft.maxTokens.trim() !== '' && (!Number.isSafeInteger(Number(builtinDraft.maxTokens)) || Number(builtinDraft.maxTokens) < 1)) {
          return setError(t('errorMaxTokens'))
        }
        const key = { presetEntryId: builtinDraft.presetEntryId, rowId: builtinDraft.rowId }
        const options = agentOptionsOfDraft(builtinDraft)
        void persist(
          { action: 'builtin', ...key, agentOptions: options },
          builtinCarries(key, options),
          'builtinSaved',
          { tool: builtinDraft.toolName },
        )
      }

      const clearBuiltinModel = (row) => {
        // `agentOptions: null` means "inherit the parent route"; the Host then
        // drops the override when the preset equals its inherited list again.
        const key = { presetEntryId: row.presetEntryId, rowId: row.rowId }
        void persist({ action: 'builtin', ...key, agentOptions: null }, builtinCarries(key, null), 'builtinCleared', { tool: row.toolName })
      }

      const resyncBuiltin = (row) => {
        void persist(
          { action: 'builtin-resync', presetEntryId: row.presetEntryId },
          (read) => (read.builtin ?? []).filter((candidate) => candidate.preset === row.preset).every((candidate) => !candidate.drift),
          'builtinResynced',
        )
      }

      const startAdd = () => {
        resetIntent()
        setBuiltinDraft(null)
        setDraft(emptyDraft(state.providers[0]?.id))
      }

      const startEdit = (definition) => {
        resetIntent()
        setBuiltinDraft(null)
        setDraft(draftOf(definition, state.providers[0]?.id))
      }

      const backendOptions = [...new Set([...KNOWN_PROVIDERS, ...(state?.provider ? [state.provider] : []), ...(backendDraft ? [backendDraft] : [])])]
      const locked = busy || draft !== null || builtinDraft !== null
      const formOpen = draft !== null || builtinDraft !== null

      return h('div', { className: 'csa-section' },
        h('style', { 'data-csa': 'styles' }, CSS),
        h('h2', { className: 'csa-title' }, t('title')),
        h('p', { className: 'csa-intro' }, t('intro')),
        error === null || formOpen ? null : h('p', { className: 'csa-error', role: 'alert' }, error),
        notice === null ? null : h('p', { className: 'csa-ok', role: 'status' }, notice),
        state === null
          ? (loading
              ? h('p', { className: 'csa-hint' }, t('loading'))
              : h('div', { className: 'csa-actions' }, h('button', { type: 'button', className: 'csa-btn', onClick: () => { void load() } }, t('retry'))))
          : h(React.Fragment, null,
              h('div', { className: 'csa-card' },
                h('div', { className: 'csa-field' },
                  h('label', { className: 'csa-label', htmlFor: 'csa-backend' }, t('backendLabel')),
                  h('div', { className: 'csa-row csa-actions' },
                    h('div', { className: 'csa-field' },
                      h(Select, {
                        id: 'csa-backend',
                        className: 'csa-input csa-mono',
                        value: backendDraft ?? state.provider,
                        options: backendOptions.map((provider) => ({ id: provider, name: provider })),
                        missing: t('optionMissing', { value: backendDraft ?? '' }),
                        disabled: busy,
                        'aria-busy': busy,
                        onChange: (event) => setBackendDraft(event.target.value),
                      })),
                    h('button', {
                      type: 'button',
                      className: 'csa-btn',
                      disabled: busy || backendDraft === state.provider,
                      onClick: applyBackend,
                    }, t('apply')),
                    state.providerRegistered
                      ? h('span', { className: 'csa-state', 'data-tone': 'ok' }, t('statusRegistered'))
                      : h('span', { className: 'csa-state', 'data-tone': 'error' }, t('statusUnregistered'))),
                  h('p', { className: 'csa-hint' }, state.providerRegistered ? t('backendHint') : `${t('backendHint')} ${t('backendMissing')}`))),
              h(BuiltinCard, {
                state,
                busy,
                locked,
                draft: builtinDraft,
                error,
                change: changeBuiltin,
                onEdit: (row) => { resetIntent(); setBuiltinDraft(modelDraftOf(row, state.providers[0]?.id)) },
                onClear: (row) => { resetIntent(); clearBuiltinModel(row) },
                onResync: (row) => { resetIntent(); resyncBuiltin(row) },
                onSave: saveBuiltinModel,
                onCancel: () => { resetIntent(); setBuiltinDraft(null) },
                t,
              }),
              draft === null
                ? h('div', { className: 'csa-actions' },
                    h('button', { type: 'button', className: 'csa-btn csa-primary', disabled: busy, onClick: startAdd }, t('add')))
                : null,
              draft === null
                ? null
                : h(DefinitionForm, {
                    draft,
                    change,
                    state,
                    busy,
                    error,
                    t,
                    onSave: submit,
                    onCancel: () => { resetIntent(); setDraft(null) },
                  }),
              state.definitions.length === 0
                ? h('div', { className: 'csa-empty' },
                    h('p', { className: 'csa-desc', style: { fontSize: '13px', color: 'inherit' } }, t('empty')),
                    h('p', { className: 'csa-hint' }, t('emptyHint')))
                : h('div', { className: 'csa-list' }, state.definitions.map((definition) => h(TypeCard, {
                    key: definition.toolName,
                    definition,
                    registered: state.registered.includes(definition.toolName),
                    locked,
                    armed: confirmName === definition.toolName,
                    onEdit: () => startEdit(definition),
                    onRemove: () => remove(definition),
                    onArm: () => { setError(null); setNotice(null); setConfirmName(definition.toolName) },
                    onDisarm: () => setConfirmName(null),
                    t,
                  })))))
    }

    /** Required Client services. */
    const inject = ['slots', 'locale']

    /**
     * Register the dictionaries and the Settings section.
     * @param {object} ctx Client root context.
     */
    function apply(ctx) {
      translate = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'custom-subagents: dictionaries')
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'custom-subagents',
        order: 21,
        label: () => translate('nav'),
        locale: NS,
      }, SubagentsSection))
    }

    return { inject, apply, SubagentsSection }
  },
})
