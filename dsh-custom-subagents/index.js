/**
 * Custom subagent types for DeepSeek Harness.
 *
 * One Host row whose config holds a list of definitions. Each definition
 * becomes one model-facing delegation tool:
 *
 * - `description` is the text the parent model reads when deciding whether to
 *   delegate to this kind of subagent. The stock `subagent` tool cannot change
 *   its wording; this plugin exists for that field.
 * - `model` is the default provider and model (with optional reasoning effort
 *   and output-token cap) that every child of this type starts on. Omit it to
 *   inherit the parent's route, as the stock tool does.
 * - `agentPreset` and `maxDepth` map one to one onto the stock options.
 *
 * Every call goes through the shipped `ctx.subagents` service exactly like
 * `@deepseek-ai/dsh-tool-subagent`, so completion notices, capacity, naming,
 * depth caps and cold resume behave identically.
 *
 * The definitions are edited on the Settings page (Client half in client.js)
 * or through the `custom_subagent_list` / `custom_subagent_save` tools. Both
 * call the same Host functions here, and both persist through the harness
 * config editor, which writes the profile patch and reloads this row.
 *
 * The plugin imports nothing from the DSH packages. A bundle linked into the
 * profile cannot resolve them from its own directory, and a second copy of a
 * package would break the runtime's error-class identity checks. It talks to
 * the Host only through `ctx`.
 *
 * @module @local/dsh-custom-subagents
 */

/** Node's deep equality, for comparing a preset override with its inherited list. */
import { isDeepStrictEqual } from 'node:util'

/** Cordis plugin identity. */
export const name = 'custom-subagents'

/** Host services the delegation tools need; the rest are read optionally. */
export const inject = ['tools', 'subagents', 'systemPrompt']

/**
 * Browser route of the Settings page. The web server matches `exact` routes
 * against the request pathname verbatim, so the path must be absolute; the
 * page fetches it relative to its own origin.
 */
export const ROUTE = '/custom-subagents'

/** Config the row falls back to. */
export const DEFAULT_CONFIG = Object.freeze({ provider: 'spawn', definitions: [] })

/** Package name of this row, used to find it in the config editor. */
const SELF = '@local/dsh-custom-subagents'

/** The plugin that declares an Agent preset; its rows are the editable preset entries. */
const PRESET_PLUGIN = '@deepseek-ai/dsh-agent-preset'

/** The shipped delegation tool; the `subagent` and `subagent_fork` rows are instances of it. */
const DELEGATION_PLUGIN = '@deepseek-ai/dsh-tool-subagent'

/** Backends the Settings page offers by name. */
const KNOWN_PROVIDERS = ['spawn', 'fork']

/** Tool names the runtime and the stock delegation tools already own. */
const RESERVED_TOOL_NAMES = new Set([
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'send_message',
  'interrupt_agent',
  'list_agents',
  'wait_agent',
  'run_code',
  'lead',
  'custom_subagent_list',
  'custom_subagent_save',
  'custom_subagent_builtin_save',
])

/** Lower-case letters, digits and underscores, starting with a letter. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/

/** Depth caps a definition may set: a positive integer, or this string. */
const PROVIDER_MANAGED_DEPTH = 'provider-managed'

/** Request body ceiling of the Settings page route, in bytes. */
const BODY_LIMIT = 262144

/** Tool names this module has registered in the process; survives row reloads. */
const ownTools = new Set()

/**
 * Validate the row config and fill defaults.
 * @param {unknown} config Raw `config` of the plugin row.
 * @returns {{provider: string, definitions: object[]}} Normalized settings.
 * @throws {TypeError} on an unknown option or a malformed value.
 */
export function normalizeConfig(config) {
  if (config === undefined || config === null) return { provider: DEFAULT_CONFIG.provider, definitions: [] }
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('custom-subagents: config must be a mapping')
  }
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) {
      throw new TypeError(`custom-subagents: config.${key} is not a custom-subagents option`)
    }
  }
  const provider = config.provider ?? DEFAULT_CONFIG.provider
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('custom-subagents: config.provider must be a non-empty provider name such as "spawn"')
  }
  if (config.definitions !== undefined && !Array.isArray(config.definitions)) {
    throw new TypeError('custom-subagents: config.definitions must be a list')
  }
  const definitions = (config.definitions ?? []).map(normalizeDefinition)
  const seen = new Set()
  for (const definition of definitions) {
    if (seen.has(definition.toolName)) {
      throw new TypeError(`custom-subagents: definitions declare "${definition.toolName}" twice`)
    }
    seen.add(definition.toolName)
  }
  return { provider: provider.trim(), definitions }
}

/**
 * Validate one subagent definition.
 * @param {unknown} raw One entry of `config.definitions`.
 * @param {number} index Position of the entry, for error messages.
 * @returns {object} Normalized definition.
 * @throws {TypeError} on a missing or malformed field.
 */
export function normalizeDefinition(raw, index) {
  const where = `custom-subagents: definitions[${index}]`
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError(`${where} must be a mapping`)
  }
  for (const key of Object.keys(raw)) {
    if (!['toolName', 'description', 'model', 'agentPreset', 'maxDepth'].includes(key)) {
      throw new TypeError(`${where}.${key} is not a definition option`)
    }
  }

  const toolName = typeof raw.toolName === 'string' ? raw.toolName.trim() : ''
  if (!TOOL_NAME.test(toolName)) {
    throw new TypeError(`${where}.toolName must match ${TOOL_NAME}; got ${JSON.stringify(raw.toolName)}`)
  }
  if (RESERVED_TOOL_NAMES.has(toolName)) {
    throw new TypeError(`${where}.toolName "${toolName}" is reserved by the runtime or the stock delegation tools`)
  }

  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  if (description === '') {
    throw new TypeError(`${where}.description is required: it is the text the model reads to decide when to delegate to this subagent`)
  }

  let model
  if (raw.model !== undefined && raw.model !== null) {
    const route = raw.model
    if (typeof route !== 'object' || route === null || Array.isArray(route)) {
      throw new TypeError(`${where}.model must be a mapping with provider and model`)
    }
    for (const key of Object.keys(route)) {
      if (!['provider', 'model', 'reasoningEffort', 'maxTokens'].includes(key)) {
        throw new TypeError(`${where}.model.${key} is not a model option`)
      }
    }
    const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
    const modelId = typeof route.model === 'string' ? route.model.trim() : ''
    if (provider === '' || modelId === '') {
      throw new TypeError(`${where}.model needs non-empty provider and model ids`)
    }
    model = { provider, model: modelId }
    if (route.reasoningEffort !== undefined && route.reasoningEffort !== null) {
      const reasoningEffort = typeof route.reasoningEffort === 'string' ? route.reasoningEffort.trim() : ''
      if (reasoningEffort === '') {
        throw new TypeError(`${where}.model.reasoningEffort must be a non-empty effort id such as "high"`)
      }
      model.reasoningEffort = reasoningEffort
    }
    if (route.maxTokens !== undefined && route.maxTokens !== null && route.maxTokens !== '') {
      // The Settings page submits form fields as text; accept a numeric string.
      const maxTokens = typeof route.maxTokens === 'string' ? Number(route.maxTokens.trim()) : route.maxTokens
      if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) {
        throw new TypeError(`${where}.model.maxTokens must be a positive integer`)
      }
      model.maxTokens = maxTokens
    }
  }

  let agentPreset
  if (raw.agentPreset !== undefined && raw.agentPreset !== null) {
    if (typeof raw.agentPreset !== 'string' || raw.agentPreset.trim() === '') {
      throw new TypeError(`${where}.agentPreset must be a non-empty preset id`)
    }
    agentPreset = raw.agentPreset.trim()
  }

  let maxDepth
  if (raw.maxDepth !== undefined && raw.maxDepth !== null && raw.maxDepth !== '') {
    // The Settings page submits the field as text; accept a numeric string.
    const candidate = typeof raw.maxDepth === 'string' && raw.maxDepth.trim() !== PROVIDER_MANAGED_DEPTH
      ? Number(raw.maxDepth.trim())
      : raw.maxDepth
    if (candidate !== PROVIDER_MANAGED_DEPTH
      && (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 1)) {
      throw new TypeError(`${where}.maxDepth must be a positive integer, or "${PROVIDER_MANAGED_DEPTH}"`)
    }
    maxDepth = candidate
  }

  return { toolName, description, model, agentPreset, maxDepth }
}

/**
 * The config shape of one definition, without keys that carry no value, so
 * the profile patch and JSON responses stay clean.
 * @param {object} definition Normalized definition.
 * @returns {object} Serializable definition.
 */
function rawOf(definition) {
  return {
    toolName: definition.toolName,
    description: definition.description,
    ...(definition.model === undefined ? {} : { model: { ...definition.model } }),
    ...(definition.agentPreset === undefined ? {} : { agentPreset: definition.agentPreset }),
    ...(definition.maxDepth === undefined ? {} : { maxDepth: definition.maxDepth }),
  }
}

/** Readable message of an unknown thrown value. */
function messageOf(reason) {
  return reason !== null && typeof reason === 'object' && typeof reason.message === 'string'
    ? reason.message
    : String(reason)
}

/**
 * The delegation depth of an agent: zero for a top-level agent, parent depth
 * plus one for a child. The persisted session header is authoritative.
 * @param {object} agent Delegating or delegatable agent.
 * @returns {number} Its depth.
 */
function delegationDepthOf(agent) {
  const runtime = agent.options?.subagentDepth
  const header = agent.session?.header?.delegationDepth
  return Math.max(typeof header === 'number' ? header : 0, typeof runtime === 'number' ? runtime : 0)
}

/**
 * The provider and model a parent currently runs on. The latest request header
 * wins; the agent's creation options are the fallback before the first request.
 * @param {object} parent Delegating agent.
 * @returns {{provider?: string, model?: string, reasoningEffort?: string}} Its route.
 */
function parentRouteOf(parent) {
  const requestConfig = parent.session?.requestHeader?.()?.config
  const options = parent.options ?? {}
  if (requestConfig === undefined) {
    return {
      provider: options.provider,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
    }
  }
  return {
    provider: requestConfig.provider,
    model: requestConfig.model,
    reasoningEffort: requestConfig.reasoningEffort,
  }
}

/**
 * Resolve the configured default route through the live LLM runtime before a
 * child is created, so an unknown provider or model fails this call with the
 * runtime's own diagnostic instead of inside the child.
 * @param {object} ctx Host context.
 * @param {object} parent Delegating agent.
 * @param {object} configured The definition's default route.
 * @param {AbortSignal} signal Tool-call cancellation.
 */
async function preflightRoute(ctx, parent, configured, signal) {
  const llm = ctx.get('llm')
  if (llm === undefined) {
    throw new Error('cannot resolve the child model because the `llm` service is unavailable')
  }
  const parentRoute = parentRouteOf(parent)
  const routeChanged = configured.provider !== parentRoute.provider || configured.model !== parentRoute.model
  // A route the parent already runs on may keep its effort; a different model
  // resolves its own default effort unless the definition names one.
  const reasoningEffort = configured.reasoningEffort ?? (routeChanged ? undefined : parentRoute.reasoningEffort)
  await llm.resolveCallConfig({
    provider: configured.provider,
    model: configured.model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }, signal)
}

/**
 * Reject definitions the chosen provider cannot serve. Stock tool instances
 * fail the same way at mount, so a misconfiguration shows on the Plugins page
 * instead of at the first delegation.
 * @param {object} provider The registered `ctx.subagents` provider.
 * @param {object[]} definitions Normalized definitions.
 * @param {object} ctx Host context.
 * @throws {Error} when any definition needs a capability the provider lacks.
 */
function assertProviderSupports(provider, definitions, ctx) {
  for (const definition of definitions) {
    if (definition.model !== undefined && !provider.capabilities.agentOptions) {
      throw new Error(`custom-subagents: provider "${provider.name}" cannot apply a default child model; definition "${definition.toolName}" sets model`)
    }
    if (definition.agentPreset !== undefined
      && (!provider.capabilities.agentPreset || provider.inheritsParentContext)) {
      throw new Error(`custom-subagents: provider "${provider.name}" cannot start a child on an independent preset; definition "${definition.toolName}" sets agentPreset (use the spawn provider)`)
    }
    if (definition.maxDepth !== undefined && definition.maxDepth !== PROVIDER_MANAGED_DEPTH
      && !provider.capabilities.depthLimit) {
      throw new Error(`custom-subagents: provider "${provider.name}" cannot enforce maxDepth; definition "${definition.toolName}" sets a numeric maxDepth (use "${PROVIDER_MANAGED_DEPTH}")`)
    }
  }
  if (definitions.some((definition) => definition.agentPreset !== undefined) && ctx.get('agentPresets') === undefined) {
    throw new Error('custom-subagents: agentPreset needs the agent-presets service, which this profile does not provide')
  }
}

/**
 * Reject a tool name another plugin already owns. Names this module registered
 * itself are allowed: the row keeps them across a reload.
 * @param {object} ctx Host context.
 * @param {object[]} definitions Normalized definitions.
 * @throws {Error} on a collision.
 */
function assertNoCollision(ctx, definitions) {
  for (const definition of definitions) {
    if (!ownTools.has(definition.toolName) && ctx.tools.get(definition.toolName) !== undefined) {
      throw new Error(`custom-subagents: a tool named "${definition.toolName}" is already registered by another plugin`)
    }
  }
}

/**
 * Read one string argument, treating an empty string as omitted. Some models
 * send `""` for optional fields they leave unset.
 * @param {unknown} value Parsed argument value.
 * @returns {string|undefined} The non-empty text, or undefined.
 */
function textArg(value) {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Build the delegation tool of one definition.
 * @param {object} ctx Host context.
 * @param {object} options
 * @param {string} options.providerName Provider the row delegates to.
 * @param {object} options.provider The registered provider instance.
 * @param {object} options.definition Normalized definition.
 * @returns {object} Tool definition for `ctx.tools.register`.
 */
function buildTool(ctx, { providerName, provider, definition }) {
  const continuable = provider.prepareContinuable !== undefined
  const promptDescription = provider.inheritsParentContext
    ? 'The task for the subagent. It already sees this conversation\'s completed turns, so build on them freely and state only what is new.'
    : 'The complete, self-contained task for the subagent. It does not share this conversation\'s context, so include everything it needs.'
  const continuation = continuable
    ? ' Use `send_message` to steer it while running or continue its conversation after it finishes.'
    : ' This backend does not accept follow-up messages.'

  return {
    name: definition.toolName,
    description: definition.description
      + ' This tool starts an independently managed subagent and immediately returns its name. If you are still online when it finishes, the runtime automatically delivers its completion notice. The notice includes the final answer unless the child sent you a message just before finishing.'
      + continuation,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        description: {
          type: 'string',
          description: 'A short (3-5 word) description of the delegated task, for display. '
            + "Use the language of the user's current request.",
        },
        name: {
          type: 'string',
          description: 'Optional short name for the subagent, unique among the subagents you create: lower-case letters, '
            + 'digits, and hyphens, starting with a letter, at most 32 characters; lead is reserved for the root agent. '
            + 'Omitted names default to agent-1, agent-2, and so on.',
        },
        prompt: {
          type: 'string',
          description: promptDescription,
        },
      },
      required: ['description', 'prompt'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', const: 'activation' },
          name: { type: 'string' },
        },
        required: ['kind', 'name'],
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) {
        throw new Error('subagent tools need a calling agent; exec.agent was undefined')
      }
      const label = textArg(args.description)
      const prompt = textArg(args.prompt)
      if (label === undefined) throw new Error('`description` must be a non-empty string')
      if (prompt === undefined) throw new Error('`prompt` must be a non-empty string')

      if (definition.model !== undefined) {
        await preflightRoute(ctx, parent, definition.model, exec.signal)
      }
      exec.signal.throwIfAborted()
      if (ctx.subagents.getProvider(providerName) !== provider) {
        throw new Error(`subagent provider "${providerName}" changed while this call was prepared; retry the delegation`)
      }
      const maxDepth = ctx.subagents.resolveMaxDepth(definition.maxDepth)
      const started = await ctx.subagents.startActivation({
        provider: providerName,
        label,
        ...(textArg(args.name) === undefined ? {} : { name: textArg(args.name) }),
        prompt: [{ type: 'text', text: prompt }],
        parent,
        ...(definition.agentPreset === undefined ? {} : { agentPreset: definition.agentPreset }),
        ...(definition.model === undefined ? {} : { agentOptions: { ...definition.model } }),
        ...(maxDepth === undefined ? {} : { maxDepth }),
        signal: exec.signal,
        delivery: 'parent',
      })
      return { kind: 'activation', name: started.name }
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Management surface: shared by the Settings page route and the agent tools. */
/* -------------------------------------------------------------------------- */

/**
 * Everything the Settings page and the list tool show.
 * @param {object} ctx Host context.
 * @param {object} settings Normalized settings of the running row.
 * @returns {Promise<object>} The state payload.
 */
async function stateOf(ctx, settings) {
  const llm = ctx.get('llm')
  const providers = llm === undefined
    ? []
    : llm.listProviders().map((provider) => ({ id: provider.id, name: provider.name }))
  let presets = []
  let presetsError
  const agentPresets = ctx.get('agentPresets')
  if (agentPresets !== undefined) {
    try {
      presets = (await agentPresets.list()).map((preset) => ({
        id: preset.id,
        ...(preset.name === undefined ? {} : { name: preset.name }),
        ...(preset.description === undefined ? {} : { description: preset.description }),
        ...(preset.broken === undefined ? {} : { broken: preset.broken }),
      }))
    } catch (error) {
      presetsError = messageOf(error)
    }
  }
  const builtin = builtinOf(ctx)
  return {
    ok: true,
    provider: settings.provider,
    providerRegistered: ctx.subagents.getProvider(settings.provider) !== undefined,
    definitions: settings.definitions.map(rawOf),
    registered: settings.definitions
      .filter((definition) => ctx.tools.get(definition.toolName) !== undefined)
      .map((definition) => definition.toolName),
    providers,
    presets,
    builtin: builtin.rows,
    ...(presetsError === undefined ? {} : { presetsError }),
    ...(builtin.unavailable === undefined ? {} : { builtinUnavailable: builtin.unavailable }),
  }
}

/**
 * The models one LLM provider advertises, with the reasoning efforts of each.
 * A provider that fails to answer fails the whole read; a model whose effort
 * lookup fails is listed with `effortError` instead of `efforts`.
 * @param {object} ctx Host context.
 * @param {string} providerId Registered provider route.
 * @returns {Promise<object>} The models payload.
 */
async function modelsOf(ctx, providerId) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('the `llm` service is unavailable')
  const advertised = await llm.listModels(providerId)
  const models = await Promise.all(advertised.map(async (model) => {
    const row = {
      id: model.id,
      name: model.name,
      ...(model.description === undefined ? {} : { description: model.description }),
    }
    try {
      const info = await llm.resolveModelInfo(providerId, model.id)
      row.reasoning = info.reasoning !== undefined
      row.efforts = (info.reasoning?.efforts ?? []).map((effort) => ({ id: effort.id, name: effort.name }))
      if (info.reasoning?.defaultEffort !== undefined) row.defaultEffort = info.reasoning.defaultEffort
    } catch (error) {
      row.effortError = messageOf(error)
    }
    return row
  }))
  return { ok: true, provider: providerId, models }
}

/**
 * Find this plugin's own row among the editable entries.
 * @param {object} ctx Host context.
 * @param {object} editor The config editor service.
 * @returns {object|undefined} The Loader entry, or undefined when not addressable.
 */
function ownEntry(ctx, editor) {
  const entries = editor.entries()
  return entries.find((entry) => entry.options?.name === SELF && entry.options?.id === name)
    ?? entries.find((entry) => entry.options?.name === SELF)
    ?? ctx.fiber?.entry
}

/**
 * Validate a candidate config and persist it through the config editor. The
 * editor writes the profile patch and reloads this row, so `apply` runs again
 * with the new definitions and the delegation tools follow.
 * @param {object} ctx Host context.
 * @param {unknown} next The complete next config: `{ provider, definitions }`.
 * @returns {Promise<object>} The persisted `{ provider, definitions }`.
 * @throws {TypeError|Error} on an invalid config, a tool-name collision, an
 *   unsupported backend, or when the config editor cannot address this row.
 */
async function saveConfig(ctx, next) {
  const settings = normalizeConfig(next)
  assertNoCollision(ctx, settings.definitions)
  const backend = ctx.subagents.getProvider(settings.provider)
  if (backend !== undefined) assertProviderSupports(backend, settings.definitions, ctx)

  const editor = ctx.get('configEditor')
  if (editor === undefined) throw new Error('configuration cannot be saved: the config editor is not composed in this profile')
  const entry = ownEntry(ctx, editor)
  if (entry === undefined) throw new Error('configuration cannot be saved: the plugin row is not addressable by the config editor')
  const provider = settings.provider
  const definitions = settings.definitions.map(rawOf)
  await editor.edit(entry, (current) => ({ ...(current ?? {}), provider, definitions }))
  return { provider, definitions }
}

/* -------------------------------------------------------------------------- */
/* Built-in delegation tools: the shipped `subagent` and `subagent_fork` rows   */
/* inside each Agent preset. Their default model lives in the preset row's    */
/* `config.plugins`, so a change overrides that preset's whole config through  */
/* the same config editor; nothing else in the list is touched.               */
/* -------------------------------------------------------------------------- */

/**
 * Visit every row of an entry list, including rows nested in groups.
 * @param {unknown} rows Entry list.
 * @param {(row: object) => void} visit Called with each mapping row.
 */
function walkRows(rows, visit) {
  if (!Array.isArray(rows)) return
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    visit(row)
    if (row.group === true) walkRows(row.config, visit)
  }
}

/**
 * The default model of one delegation row as the stock tool accepts it, or
 * null to inherit the parent's route.
 * @param {unknown} value Raw `agentOptions`.
 * @returns {object|null} Clean options, or null when absent.
 * @throws {TypeError} on a malformed value.
 */
function normalizeAgentOptions(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('agentOptions must be a mapping with provider and model, or null to inherit the parent route')
  }
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (provider === '' || model === '') {
    throw new TypeError('agentOptions needs non-empty provider and model ids, or null to inherit the parent route')
  }
  const options = { provider, model }
  if (value.reasoningEffort !== undefined && value.reasoningEffort !== null && value.reasoningEffort !== '') {
    if (typeof value.reasoningEffort !== 'string' || value.reasoningEffort.trim() === '') {
      throw new TypeError('agentOptions.reasoningEffort must be a non-empty effort id')
    }
    options.reasoningEffort = value.reasoningEffort.trim()
  }
  if (value.maxTokens !== undefined && value.maxTokens !== null && value.maxTokens !== '') {
    const maxTokens = typeof value.maxTokens === 'string' ? Number(value.maxTokens.trim()) : value.maxTokens
    if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new TypeError('agentOptions.maxTokens must be a positive integer')
    options.maxTokens = maxTokens
  }
  return options
}

/**
 * A copy of an entry list without the delegation rows' `agentOptions`, so a
 * preset override compares equal to its inherited list when the default
 * models are the only difference.
 * @param {unknown} plugins Entry list.
 * @returns {unknown} The copy.
 */
function withoutAgentOptions(plugins) {
  const copy = structuredClone(plugins)
  walkRows(copy, (row) => {
    if (row.name !== DELEGATION_PLUGIN || row.config === undefined || row.config === null) return
    delete row.config.agentOptions
  })
  return copy
}

/**
 * Every shipped delegation row across the Agent presets, with the override
 * state of its preset row. `drift` is true when the override differs from the
 * inherited list in more than the default models, which is what a DSH upgrade
 * that changes a shipped preset leaves behind.
 * @param {object} ctx Host context.
 * @returns {{rows: object[], unavailable?: string}} The rows, or why none could be read.
 */
function builtinOf(ctx) {
  const editor = ctx.get('configEditor')
  if (editor === undefined) return { rows: [], unavailable: 'the config editor is not composed in this profile' }
  const entries = editor.entries()
    .filter((entry) => entry.options?.name === PRESET_PLUGIN && Array.isArray(entry.options.config?.plugins))
  const configuration = editor.configuration()
  const rows = []
  for (const entry of entries) {
    const preset = entry.options.config.id
    const record = configuration.find((candidate) => candidate.entry.id === entry.id)
    const overridden = record !== undefined && Object.keys(record.override).length > 0
    const drift = record !== undefined && overridden
      && !isDeepStrictEqual(withoutAgentOptions(record.override.plugins), withoutAgentOptions(record.inherited.plugins))
    walkRows(entry.options.config.plugins, (row) => {
      if (row.name !== DELEGATION_PLUGIN) return
      const config = row.config ?? {}
      rows.push({
        preset,
        presetEntryId: entry.id,
        rowId: row.id,
        toolName: typeof config.toolName === 'string' ? config.toolName : 'subagent',
        provider: typeof config.provider === 'string' ? config.provider : '',
        modelSelection: config.modelSelection === true,
        agentOptions: config.agentOptions === undefined || config.agentOptions === null ? null : { ...config.agentOptions },
        overridden,
        drift,
      })
    })
  }
  return { rows }
}

/**
 * Give one delegation row its default model, or take it away.
 * @param {unknown} current The preset row's current config.
 * @param {string} rowId The delegation row's id.
 * @param {object|null} options Clean `agentOptions`, or null to inherit.
 * @returns {object} The next config.
 * @throws {Error} when the row is not found exactly once.
 */
function patchDelegationRow(current, rowId, options) {
  const next = structuredClone(current ?? {})
  let found = 0
  walkRows(next.plugins, (row) => {
    if (row.id !== rowId || row.name !== DELEGATION_PLUGIN) return
    found += 1
    row.config = { ...(row.config ?? {}) }
    if (options === null) delete row.config.agentOptions
    else row.config.agentOptions = { ...options }
  })
  if (found !== 1) throw new Error(`expected exactly one delegation row "${rowId}" in the preset, found ${found}`)
  return next
}

/**
 * The preset's inherited plugin list carrying every default model the current
 * override stored, so an override written before an upgrade follows the new
 * list instead of pinning the old one.
 * @param {unknown} current The preset row's current config.
 * @param {unknown} inherited The preset row's inherited config.
 * @returns {object} The next config.
 * @throws {Error} when there is no inherited list.
 */
function reapplyOntoInherited(current, inherited) {
  const saved = new Map()
  walkRows(current?.plugins, (row) => {
    if (row.name === DELEGATION_PLUGIN && row.config?.agentOptions !== undefined) saved.set(row.id, structuredClone(row.config.agentOptions))
  })
  const next = structuredClone(inherited ?? {})
  if (!Array.isArray(next.plugins)) throw new Error('the preset has no inherited plugin list to re-apply onto')
  walkRows(next.plugins, (row) => {
    if (row.name !== DELEGATION_PLUGIN) return
    row.config = { ...(row.config ?? {}) }
    const options = saved.get(row.id)
    if (options === undefined) delete row.config.agentOptions
    else row.config.agentOptions = options
  })
  return next
}

/**
 * Set, clear, or re-apply default models of one preset's delegation rows.
 * @param {object} ctx Host context.
 * @param {object} request `{ presetEntryId, action, rowId?, agentOptions? }`.
 * @returns {Promise<{rows: object[], unavailable?: string}>} The rows after the change.
 * @throws {TypeError|Error} on a malformed request or an unaddressable preset.
 */
async function saveBuiltin(ctx, request) {
  const editor = ctx.get('configEditor')
  if (editor === undefined) throw new Error('configuration cannot be saved: the config editor is not composed in this profile')
  const entry = editor.entries().find((candidate) => candidate.id === request.presetEntryId && candidate.options?.name === PRESET_PLUGIN)
  if (entry === undefined) throw new Error(`preset row ${JSON.stringify(request.presetEntryId)} is not addressable by the config editor`)
  if (request.action === 'resync') {
    await editor.edit(entry, (current, inherited) => reapplyOntoInherited(current, inherited))
  } else {
    if (typeof request.rowId !== 'string' || request.rowId === '') throw new TypeError('rowId is required')
    // The route sends `action: 'builtin'` with `agentOptions: null` to clear;
    // the tool sends `action: 'clear'`. Both end as null here.
    const options = request.action === 'clear' ? null : normalizeAgentOptions(request.agentOptions)
    await editor.edit(entry, (current) => patchDelegationRow(current, request.rowId, options))
  }
  return builtinOf(ctx)
}

/** Send one JSON response without caching. */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * Read a bounded UTF-8 body.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {number} limit Byte ceiling.
 * @returns {Promise<string|null>} Body text, or null past the ceiling.
 */
function readBoundedBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) {
        done = true
        resolve(null)
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

/**
 * Answer one request of the Settings page.
 * @param {object} ctx Host context.
 * @param {import('node:http').IncomingMessage} req Request.
 * @param {import('node:http').ServerResponse} res Response.
 * @param {object} settings Normalized settings of the running row.
 */
async function handle(ctx, req, res, settings) {
  if (req.method !== 'POST') {
    res.statusCode = 405
    res.setHeader('allow', 'POST')
    res.end()
    return
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
    sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
    return
  }
  const body = await readBoundedBody(req, BODY_LIMIT)
  if (body === null) {
    sendJson(res, 413, { ok: false, error: 'request body is too large' })
    return
  }
  let request
  try {
    request = JSON.parse(body)
  } catch {
    sendJson(res, 400, { ok: false, error: 'request body must be JSON' })
    return
  }
  if (typeof request !== 'object' || request === null) {
    sendJson(res, 400, { ok: false, error: 'request body must be a JSON object' })
    return
  }
  try {
    switch (request.action) {
      case 'state':
        sendJson(res, 200, await stateOf(ctx, settings))
        return
      case 'models': {
        if (typeof request.provider !== 'string' || request.provider === '') {
          sendJson(res, 400, { ok: false, error: 'models needs a provider id' })
          return
        }
        sendJson(res, 200, await modelsOf(ctx, request.provider))
        return
      }
      case 'save':
        sendJson(res, 200, { ok: true, ...(await saveConfig(ctx, {
          provider: request.provider,
          definitions: request.definitions,
        })) })
        return
      case 'builtin': {
        const builtin = await saveBuiltin(ctx, request)
        sendJson(res, 200, { ok: true, builtin: builtin.rows, ...(builtin.unavailable === undefined ? {} : { builtinUnavailable: builtin.unavailable }) })
        return
      }
      case 'builtin-resync': {
        const builtin = await saveBuiltin(ctx, { ...request, action: 'resync' })
        sendJson(res, 200, { ok: true, builtin: builtin.rows, ...(builtin.unavailable === undefined ? {} : { builtinUnavailable: builtin.unavailable }) })
        return
      }
      default:
        sendJson(res, 400, { ok: false, error: `unknown action ${JSON.stringify(request.action)}` })
    }
  } catch (error) {
    sendJson(res, 400, { ok: false, error: messageOf(error) })
  }
}

/** One shipped delegation row as the state reports it. */
const BUILTIN_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    preset: { type: 'string' },
    presetEntryId: { type: 'string' },
    rowId: { type: 'string' },
    toolName: { type: 'string' },
    provider: { type: 'string' },
    modelSelection: { type: 'boolean' },
    agentOptions: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
    overridden: { type: 'boolean' },
    drift: { type: 'boolean' },
  },
  required: ['preset', 'presetEntryId', 'rowId', 'toolName', 'provider', 'modelSelection', 'agentOptions', 'overridden', 'drift'],
}

/** Output schema shared by the two management tools. */
const STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    provider: { type: 'string' },
    providerRegistered: { type: 'boolean' },
    definitions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          toolName: { type: 'string' },
          description: { type: 'string' },
          model: { type: 'object', additionalProperties: true },
          agentPreset: { type: 'string' },
          maxDepth: {},
        },
      },
    },
    registered: { type: 'array', items: { type: 'string' } },
    providers: { type: 'array', items: { type: 'object', additionalProperties: true } },
    presets: { type: 'array', items: { type: 'object', additionalProperties: true } },
    presetsError: { type: 'string' },
    builtin: { type: 'array', items: BUILTIN_ROW_SCHEMA },
    builtinUnavailable: { type: 'string' },
  },
  required: ['ok', 'provider', 'providerRegistered', 'definitions', 'registered', 'providers', 'presets', 'builtin'],
}

/** Output schema of the built-in tool save. */
const BUILTIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    builtin: { type: 'array', items: BUILTIN_ROW_SCHEMA },
    builtinUnavailable: { type: 'string' },
  },
  required: ['ok', 'builtin'],
}

/**
 * Register the two management tools and the Settings page route. Both callers
 * share `stateOf` and `saveConfig`.
 * @param {object} ctx Host context.
 * @param {object} settings Normalized settings of the running row.
 */
function registerManagement(ctx, settings) {
  const tool = (definition) => ctx.effect(() => ctx.tools.register(definition))
  tool({
    name: 'custom_subagent_list',
    description: 'List the custom subagent types of this profile: each tool name, its description, default model, preset and depth cap, whether the tool is currently registered, the subagent backend in use, and the LLM providers and agent presets a definition may reference. Also lists the built-in delegation tools (`subagent`, `subagent_fork`) of every Agent preset with their default model and override state; custom_subagent_builtin_save changes those.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: STATE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    isConcurrencySafe: () => true,
    execute: () => stateOf(ctx, settings),
    presentCall: () => ({ card: 'generic', title: 'List custom subagent types', kind: 'read' }),
  })
  tool({
    name: 'custom_subagent_save',
    description: 'Replace the custom subagent types of this profile. Pass the complete list in `definitions`; entries you leave out are removed. Each entry has toolName, description, optional model { provider, model, reasoningEffort?, maxTokens? }, optional agentPreset and optional maxDepth. Omit `provider` to keep the current subagent backend. The plugin reloads at once and its delegation tools follow the new list. Invalid definitions are rejected and nothing is written. Replacing is destructive, so pass confirm: true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        provider: { type: 'string', description: 'Subagent backend for every definition; omit to keep the current one.' },
        definitions: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'The complete definition list; it replaces the current one.',
        },
        confirm: { type: 'boolean', description: 'Must be true to replace the list.' },
      },
      required: ['definitions', 'confirm'],
    },
    output: {
      schema: STATE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      if (args.confirm !== true) {
        throw new Error('custom_subagent_save replaces every definition; pass confirm: true')
      }
      const saved = await saveConfig(ctx, {
        provider: typeof args.provider === 'string' && args.provider.trim() !== '' ? args.provider : settings.provider,
        definitions: args.definitions,
      })
      // `settings` predates the reload this save triggered; report the list it
      // persisted and let `stateOf` supply the live registration and catalogs.
      // The reloaded row registers its tools in deferred effects, so yield once
      // before reading them back.
      await new Promise((resolve) => setTimeout(resolve, 0))
      return { ...(await stateOf(ctx, settings)), ...saved }
    },
    presentCall: () => ({ card: 'generic', title: 'Save custom subagent types', kind: 'edit' }),
  })
  tool({
    name: 'custom_subagent_builtin_save',
    description: 'Set, clear, or re-apply the default model of the built-in delegation tools (`subagent`, `subagent_fork`) in one Agent preset. action "set" stores agentOptions { provider, model, reasoningEffort?, maxTokens? } for the row `rowId`; "clear" removes it so children inherit the parent route; "resync" re-applies every stored default onto the preset\'s latest built-in plugin list, which is what to do after a DSH upgrade changed a shipped preset. Read `presetEntryId` and `rowId` from custom_subagent_list. The preset row reloads: new sessions use the new default, open sessions keep theirs. A preset override replaces its whole plugin list, so pass confirm: true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        presetEntryId: { type: 'string', description: 'Loader entry id of the preset row, such as "include:preset-standard".' },
        action: { type: 'string', enum: ['set', 'clear', 'resync'], description: '"set" needs rowId and agentOptions; "clear" needs rowId; "resync" needs neither.' },
        rowId: { type: 'string', description: 'Delegation row id inside the preset, such as "tool-subagent" or "tool-subagent-fork".' },
        agentOptions: { type: 'object', additionalProperties: true, description: '{ provider, model, reasoningEffort?, maxTokens? } for "set".' },
        confirm: { type: 'boolean', description: 'Must be true.' },
      },
      required: ['presetEntryId', 'action', 'confirm'],
    },
    output: {
      schema: BUILTIN_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      if (args.confirm !== true) {
        throw new Error('custom_subagent_builtin_save overrides a preset\'s plugin list; pass confirm: true')
      }
      const builtin = await saveBuiltin(ctx, args)
      return { ok: true, builtin: builtin.rows, ...(builtin.unavailable === undefined ? {} : { builtinUnavailable: builtin.unavailable }) }
    },
    presentCall: (args) => ({ card: 'generic', title: `${args.action} built-in subagent default model`, kind: 'edit' }),
  })

  // The route lives on a context that has the web server; without one (a
  // headless profile) the tools above still work and nothing else mounts.
  ctx.inject(['webServer', 'connection'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: ROUTE,
      auth: 'required',
      handler: (req, res, peer) => {
        if (peer?.principal.kind !== 'owner') {
          sendJson(res, 403, { ok: false, error: 'owner access is required' })
          return undefined
        }
        return handle(webCtx, req, res, settings)
      },
    }), `custom-subagents: ${ROUTE}`)
  })
}

/**
 * Register one delegation tool per configured definition, plus the management
 * surface over the same config.
 * @param {object} ctx Host context.
 * @param {unknown} config Raw `config` of the plugin row.
 * @throws {TypeError|Error} on a malformed config or an unsupported provider.
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const { provider: providerName, definitions } = settings
  assertNoCollision(ctx, definitions)
  if (definitions.length === 0) {
    ctx.logger.info('custom-subagents: no definitions configured; add some on the Settings page')
  }

  /** Disposers of the registered tools, keyed by tool name; empty while the provider is absent. */
  let mounted = new Map()

  const unmount = () => {
    for (const [toolName, dispose] of mounted) {
      dispose()
      ownTools.delete(toolName)
    }
    mounted = new Map()
  }

  const mount = (provider) => {
    assertProviderSupports(provider, definitions, ctx)
    const next = new Map()
    for (const definition of definitions) {
      const tool = buildTool(ctx, { providerName, provider, definition })
      next.set(definition.toolName, ctx.effect(() => ctx.tools.register(tool)))
      ownTools.add(definition.toolName)
    }
    mounted = next
    ctx.logger.info(`custom-subagents: registered ${[...mounted.keys()].join(', ')} on provider "${providerName}"`)
  }

  /** Tool names a scope can currently call. */
  const visibleNames = (scope) => definitions
    .filter((definition) => mounted.has(definition.toolName) && ctx.tools.get(definition.toolName, scope) !== undefined)
    .map((definition) => definition.toolName)

  // The stock delegation guidance lists only the stock tools, so these tools
  // carry their own guidance in the same prompt slot.
  ctx.systemPrompt.section({
    name: 'tool:custom-subagents',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    retirement: 'The custom subagent tools are no longer available. Their instructions no longer apply.',
    text: (context) => {
      const names = visibleNames(context.scope)
      if (names.length === 0) return ''
      const list = names.map((toolName) => `\`${toolName}\``).join(', ')
      return `${list} delegate to specialized subagents. Start independent delegations together in one assistant message and keep working while they run. `
        + 'When only waiting for their results remains, end your turn instead of sleeping or polling; each completion notice starts a new turn. '
        + 'Collect the results you need before giving the user a final answer.'
    },
  })
  ctx.systemPrompt.context({
    name: 'tool:custom-subagents:depth',
    order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
    text: (context) => {
      if (context.agent === undefined || mounted.size === 0) return ''
      const visible = visibleNames(context.scope)
      if (visible.length === 0) return ''
      const depth = delegationDepthOf(context.agent)
      const lines = []
      for (const definition of definitions) {
        if (!visible.includes(definition.toolName)) continue
        const maxDepth = ctx.subagents.resolveMaxDepth(definition.maxDepth)
        if (maxDepth === undefined || depth < maxDepth) continue
        lines.push(`Delegation depth for \`${definition.toolName}\`: current ${depth}, maximum ${maxDepth}, remaining levels 0. `
          + `Do not call \`${definition.toolName}\` at this depth; carry out the work directly.`)
      }
      return lines.join('\n')
    },
  })

  // Provider load order and reloads change availability while this plugin stays
  // active; the tools exist exactly while their provider does.
  ctx.on('subagent/provider-added', (provider) => {
    if (provider.name !== providerName || mounted.size !== 0) return
    try {
      mount(provider)
    } catch (error) {
      ctx.logger.error(messageOf(error))
    }
  })
  ctx.on('subagent/provider-removed', (removedName) => {
    if (removedName === providerName) unmount()
  })
  const present = ctx.subagents.getProvider(providerName)
  // The Settings route and the management tools register before the delegation
  // tools: a definition the backend rejects must still leave the page able to
  // read the config and fix it.
  registerManagement(ctx, settings)
  if (present !== undefined) {
    mount(present)
  } else {
    ctx.logger.info(`custom-subagents: subagent provider "${providerName}" is not registered yet; its tools will register when it appears`)
  }
}
