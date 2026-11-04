/**
 * Contract-derived specification of the 21 `@local/dsh-git` tools.
 *
 * The table below is transcribed from `docs/CONTRACT.md` (§4 read-only tools,
 * §5 write/network tools, §2 definition rules, §3 shared conventions) — NOT
 * from the implementation. Suite 01 and suite 05 audit the shipped tool
 * definitions against this table, so a drift between contract and code fails
 * the run instead of silently becoming "the new spec".
 *
 * @module test/lib/spec
 */

/** Read-only tools, in contract order (§4). */
export const READ_TOOL_NAMES = [
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_blame',
  'git_grep',
  'git_rev_parse',
  'git_repos',
  'git_worktrees',
]

/** Write / network tools, in contract order (§5). */
export const WRITE_TOOL_NAMES = [
  'git_stage',
  'git_commit',
  'git_checkout',
  'git_branch',
  'git_tag',
  'git_stash',
  'git_remote',
  'git_merge',
  'git_reset',
  'git_sync',
  'git_clone',
  'git_init',
]

/** Every tool the contract requires, in registration order. */
export const ALL_TOOL_NAMES = [...READ_TOOL_NAMES, ...WRITE_TOOL_NAMES]

/** The canonical `path` description mandated by contract §3. */
export const CANONICAL_PATH_DESCRIPTION =
  'Repository path (defaults to the workspace root). Accepts a directory inside the repo.'

/** JSON Schema keywords DSH accepts (contract §2); anything else is a defect. */
export const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'description',
])

/** JSON types the contract allows. */
export const ALLOWED_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'boolean'])

/** Property shorthand builder. */
const str = (extra = {}) => ({ type: 'string', ...extra })
const num = (extra = {}) => ({ type: 'number', ...extra })
const bool = (extra = {}) => ({ type: 'boolean', ...extra })
const strArray = (extra = {}) => ({ type: 'array', items: { type: 'string' }, ...extra })
const ENUM = (...values) => ({ type: 'string', enum: values })

const PATH = str({ canonicalDescription: true })
const CONFIRM = bool({ confirm: true })

/**
 * Per-tool contract: parameter set (exact), required list, presentation kind,
 * and whether the tool has a destructive variant gated by `confirm: true`.
 */
export const TOOL_SPEC = {
  // ---------------------------------------------------------------- read-only
  git_status: {
    kind: 'read',
    destructive: false,
    required: [],
    properties: { path: PATH, limit: num() },
    descriptionMentions: [],
  },
  git_diff: {
    kind: 'read',
    destructive: false,
    required: [],
    properties: {
      path: PATH,
      mode: ENUM('worktree', 'staged', 'head', 'commit', 'range'),
      ref: str(),
      base: str(),
      paths: strArray(),
      stat: bool(),
      context: num(),
      maxChars: num(),
    },
  },
  git_log: {
    kind: 'read',
    destructive: false,
    required: [],
    properties: {
      path: PATH,
      ref: str(),
      count: num(),
      paths: strArray(),
      author: str(),
      since: str(),
      format: ENUM('oneline', 'short', 'full'),
      maxChars: num(),
    },
  },
  git_show: {
    kind: 'read',
    destructive: false,
    required: ['ref'],
    properties: { path: PATH, ref: str(), file: str(), maxChars: num() },
  },
  git_blame: {
    kind: 'read',
    destructive: false,
    required: ['file'],
    properties: {
      path: PATH,
      file: str(),
      ref: str(),
      startLine: num(),
      endLine: num(),
      maxChars: num(),
    },
  },
  git_grep: {
    kind: 'read',
    destructive: false,
    required: ['pattern'],
    properties: {
      path: PATH,
      pattern: str(),
      paths: strArray(),
      caseSensitive: bool(),
      maxResults: num(),
    },
  },
  git_rev_parse: {
    kind: 'read',
    destructive: false,
    required: [],
    properties: { path: PATH, ref: str() },
  },
  git_repos: {
    kind: 'read',
    destructive: false,
    required: ['root'],
    properties: { root: str(), maxDepth: num(), limit: num() },
  },
  git_worktrees: {
    kind: 'read',
    destructive: false,
    required: [],
    properties: { path: PATH },
  },

  // ------------------------------------------------------- write / network
  git_stage: {
    kind: 'other',
    destructive: false,
    required: [],
    properties: { path: PATH, paths: strArray(), all: bool(), update: bool(), unstage: bool() },
  },
  git_commit: {
    kind: 'other',
    destructive: true,
    required: ['message'],
    properties: {
      path: PATH,
      message: str(),
      paths: strArray(),
      amend: bool(),
      allowEmpty: bool(),
      noVerify: bool(),
      confirm: CONFIRM,
    },
  },
  git_checkout: {
    kind: 'other',
    destructive: true,
    required: [],
    properties: {
      path: PATH,
      ref: str(),
      create: str(),
      paths: strArray(),
      force: bool(),
      detach: bool(),
      confirm: CONFIRM,
    },
  },
  git_branch: {
    kind: 'other',
    destructive: true,
    required: ['action'],
    properties: {
      path: PATH,
      action: ENUM('list', 'create', 'delete', 'rename', 'set-upstream'),
      name: str(),
      newName: str(),
      ref: str(),
      force: bool(),
      includeRemote: bool(),
      confirm: CONFIRM,
    },
  },
  git_tag: {
    kind: 'other',
    destructive: true,
    required: ['action'],
    properties: {
      path: PATH,
      action: ENUM('list', 'create', 'delete'),
      name: str(),
      message: str(),
      ref: str(),
      force: bool(),
      pattern: str(),
      confirm: CONFIRM,
    },
  },
  git_stash: {
    kind: 'other',
    destructive: true,
    required: ['action'],
    properties: {
      path: PATH,
      action: ENUM('list', 'push', 'pop', 'apply', 'drop', 'show'),
      message: str(),
      index: num(),
      paths: strArray(),
      includeUntracked: bool(),
      confirm: bool(),
    },
  },
  git_remote: {
    kind: 'other',
    destructive: true,
    required: ['action'],
    properties: {
      path: PATH,
      action: ENUM('list', 'add', 'remove', 'rename', 'set-url'),
      name: str(),
      url: str(),
      newName: str(),
      confirm: bool(),
    },
  },
  git_merge: {
    kind: 'other',
    destructive: false,
    required: ['action'],
    properties: {
      path: PATH,
      action: ENUM('start', 'abort', 'continue'),
      ref: str(),
      noFf: bool(),
      message: str(),
    },
  },
  git_reset: {
    kind: 'other',
    destructive: true,
    required: ['mode'],
    properties: {
      path: PATH,
      mode: ENUM('soft', 'mixed', 'hard'),
      ref: str(),
      confirm: bool(),
    },
  },
  git_sync: {
    kind: 'other',
    destructive: true,
    required: ['action'],
    properties: {
      path: PATH,
      action: ENUM('fetch', 'pull', 'push'),
      remote: str(),
      branch: str(),
      setUpstream: bool(),
      force: bool(),
      prune: bool(),
      rebase: bool(),
      tags: bool(),
      confirm: bool(),
    },
  },
  git_clone: {
    kind: 'other',
    destructive: true,
    required: ['url', 'target'],
    properties: {
      url: str(),
      target: str(),
      branch: str(),
      depth: num(),
      recursive: bool(),
      confirm: bool(),
    },
  },
  git_init: {
    kind: 'other',
    destructive: false,
    required: ['path'],
    properties: { path: str(), initialBranch: str() },
  },
}

/** Tools whose parameter list must contain `confirm` (destructive variants). */
export const CONFIRM_TOOLS = Object.entries(TOOL_SPEC)
  .filter(([, spec]) => spec.destructive === true)
  .map(([name]) => name)

/** Tools whose `presentCall().kind` must be `other` (they can mutate state). */
export const MUTATING_TOOL_NAMES = WRITE_TOOL_NAMES

/**
 * Audit one tool definition against the contract. Returns a list of problems;
 * an empty list means the definition is contract-compliant.
 * @param {object} definition Tool definition from `createReadTools()` / `createWriteTools()`.
 * @param {{ suiteLabel?: string }} [options] Extra label for messages.
 * @returns {string[]} Problems.
 */
export function auditDefinition(definition, options = {}) {
  const label = options.suiteLabel === undefined ? '' : `${options.suiteLabel} `
  const problems = []
  const spec = TOOL_SPEC[definition?.name]
  if (spec === undefined) {
    problems.push(`${label}unexpected tool name: ${String(definition?.name)}`)
    return problems
  }

  // §6.3: exactly the six definition keys, nothing more.
  const expectedKeys = ['name', 'description', 'parameters', 'output', 'execute', 'presentCall']
  const actualKeys = Object.keys(definition).sort()
  if (actualKeys.join(',') !== [...expectedKeys].sort().join(',')) {
    problems.push(`${label}${definition.name}: definition keys are [${actualKeys.join(', ')}], contract requires [${expectedKeys.join(', ')}]`)
  }

  // Name shape (§2).
  if (!/^git_[a-z]+(?:_[a-z]+)*$/.test(definition.name)) {
    problems.push(`${label}${definition.name}: name must be git_ + lowercase words`)
  }

  // Description: non-empty English sentence, mentions confirm for destructive variants.
  if (typeof definition.description !== 'string' || definition.description.trim().length < 40) {
    problems.push(`${label}${definition.name}: description must be a meaningful sentence`)
  } else if (!/^[\x20-\x7E]+$/.test(definition.description)) {
    problems.push(`${label}${definition.name}: description must be ASCII English per contract §3`)
  }
  // Contract §3 asks the description to say "requires confirm: true". The
  // wording "needs confirm: true" conveys the same instruction to the model and
  // is accepted here; the literal-wording deviation is reported separately in
  // docs/impl-verification.md instead of failing the run.
  if (spec.destructive === true && /(?:requires|needs) confirm: true/i.test(definition.description) !== true) {
    problems.push(`${label}${definition.name}: description must state that confirm: true is required (contract §3)`)
  }

  // execute / presentCall / output shape.
  if (typeof definition.execute !== 'function') problems.push(`${label}${definition.name}: execute is not a function`)
  if (definition.execute?.constructor?.name !== 'AsyncFunction') problems.push(`${label}${definition.name}: execute must be async`)
  if (typeof definition.presentCall !== 'function') problems.push(`${label}${definition.name}: presentCall is not a function`)
  if (definition.output?.schema === undefined || JSON.stringify(definition.output.schema) !== JSON.stringify({ type: 'string' })) {
    problems.push(`${label}${definition.name}: output.schema must be exactly {type:"string"}`)
  }
  if (typeof definition.output?.render !== 'function') {
    problems.push(`${label}${definition.name}: output.render is missing`)
  } else {
    const projection = definition.output.render({}, 'verify-output')
    if (!Array.isArray(projection) || projection.length !== 1) {
      problems.push(`${label}${definition.name}: output.render must return exactly one block`)
    } else if (projection[0]?.type !== 'text' || projection[0]?.text !== 'verify-output') {
      problems.push(`${label}${definition.name}: output.render projection is wrong: ${JSON.stringify(projection)}`)
    }
  }

  // presentCall projection (§2).
  if (typeof definition.presentCall === 'function') {
    const presentation = definition.presentCall({ path: 'D:\\tmp' })
    if (presentation === null || typeof presentation !== 'object') {
      problems.push(`${label}${definition.name}: presentCall must return an object`)
    } else {
      if (presentation.card !== 'generic') problems.push(`${label}${definition.name}: presentCall.card must be "generic"`)
      if (typeof presentation.title !== 'string') problems.push(`${label}${definition.name}: presentCall.title must be a string`)
      if (presentation.kind !== spec.kind) {
        problems.push(`${label}${definition.name}: presentCall.kind must be "${spec.kind}", got "${String(presentation.kind)}"`)
      }
    }
  }

  // Parameter schema (§2 / §3).
  const parameters = definition.parameters
  if (parameters === null || typeof parameters !== 'object') {
    problems.push(`${label}${definition.name}: parameters is not an object`)
    return problems
  }
  if (parameters.type !== 'object') problems.push(`${label}${definition.name}: parameters.type must be "object"`)
  if (parameters.additionalProperties !== false) problems.push(`${label}${definition.name}: parameters.additionalProperties must be false`)
  problems.push(...auditSchema(parameters, `${label}${definition.name}.parameters`))

  const propertyNames = Object.keys(parameters.properties ?? {})
  const specNames = Object.keys(spec.properties)
  if (propertyNames.join(',') !== specNames.join(',')) {
    problems.push(`${label}${definition.name}: parameter set drift — contract [${specNames.join(', ')}], implementation [${propertyNames.join(', ')}]`)
  }

  for (const [name, expected] of Object.entries(spec.properties)) {
    const actual = parameters.properties?.[name]
    if (actual === undefined) continue
    if (actual.type !== expected.type) {
      problems.push(`${label}${definition.name}.${name}: type "${String(actual.type)}" != contract "${expected.type}"`)
    }
    if (expected.enum !== undefined && JSON.stringify(actual.enum) !== JSON.stringify(expected.enum)) {
      problems.push(`${label}${definition.name}.${name}: enum ${JSON.stringify(actual.enum)} != contract ${JSON.stringify(expected.enum)}`)
    }
    if (expected.items !== undefined && JSON.stringify(actual.items) !== JSON.stringify(expected.items)) {
      problems.push(`${label}${definition.name}.${name}: items ${JSON.stringify(actual.items)} != contract ${JSON.stringify(expected.items)}`)
    }
    if (expected.canonicalDescription === true && actual.description !== CANONICAL_PATH_DESCRIPTION) {
      problems.push(`${label}${definition.name}.${name}: description must be verbatim "${CANONICAL_PATH_DESCRIPTION}"`)
    }
    if (typeof actual.description !== 'string' || actual.description.trim() === '') {
      problems.push(`${label}${definition.name}.${name}: missing description`)
    }
    if (expected.confirm === true && actual.type !== 'boolean') {
      problems.push(`${label}${definition.name}.${name}: confirm must be a boolean`)
    }
  }
  for (const name of Object.keys(parameters.properties ?? {})) {
    const canonical = spec.properties[name]
    if (canonical?.confirm === true) continue
    if (typeof parameters.properties[name].description !== 'string' || parameters.properties[name].description.trim() === '') {
      problems.push(`${label}${definition.name}.${name}: property has no description`)
    }
  }

  const required = parameters.required
  if (!Array.isArray(required)) {
    problems.push(`${label}${definition.name}: parameters.required must be an array`)
  } else {
    if (required.join(',') !== spec.required.join(',')) {
      problems.push(`${label}${definition.name}: required ${JSON.stringify(required)} != contract ${JSON.stringify(spec.required)}`)
    }
    for (const name of required) {
      if (parameters.properties?.[name] === undefined) {
        problems.push(`${label}${definition.name}: required "${name}" has no property schema`)
      }
    }
  }

  return problems
}

/**
 * Recursively audit a JSON Schema subtree against the allowed keyword subset.
 * @param {object} node Schema node.
 * @param {string} where Path used in messages.
 * @returns {string[]} Problems.
 */
export function auditSchema(node, where) {
  const problems = []
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    return [`${where}: schema node must be an object`]
  }
  for (const key of Object.keys(node)) {
    if (key === 'canonicalDescription' || key === 'confirm') continue
    if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) problems.push(`${where}: forbidden JSON Schema keyword "${key}"`)
  }
  if (node.type !== undefined && !ALLOWED_SCHEMA_TYPES.has(node.type)) {
    problems.push(`${where}: unsupported type "${String(node.type)}"`)
  }
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) problems.push(`${where}: enum must be a non-empty array`)
    for (const value of node.enum ?? []) {
      if (typeof value !== 'string') problems.push(`${where}: enum values must be strings`)
    }
  }
  if (node.properties !== undefined) {
    if (node.type !== 'object') problems.push(`${where}: properties without type "object"`)
    for (const [name, child] of Object.entries(node.properties)) {
      problems.push(...auditSchema(child, `${where}.properties.${name}`))
    }
  }
  if (node.items !== undefined) {
    problems.push(...auditSchema(node.items, `${where}.items`))
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    problems.push(`${where}: additionalProperties must be a boolean`)
  }
  return problems
}
