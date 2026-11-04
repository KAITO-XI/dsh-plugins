/**
 * Suite 05 — cordis host-plugin contract and static hard constraints.
 *
 * `index.js` is the host half of the bundle. It is imported as a real ESM
 * module and driven with a fake `ctx` whose `tools.register` collects
 * definitions, which proves what the DSH host would actually see. On top of the
 * registration contract this suite enforces the hard constraints from
 * `CONTRACT.md` §0 by scanning the runtime sources (built-in modules only, no
 * shell, no `console.*` on the MCP stdout path) and checks the packaging
 * metadata against the code.
 *
 * @module test/suites/05-cordis
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { PLUGIN_DIR } from '../lib/env.mjs'
import {
  ALL_TOOL_NAMES,
  TOOL_SPEC,
  auditDefinition,
  CANONICAL_PATH_DESCRIPTION,
} from '../lib/spec.mjs'
import { allDefinitions, check, contains, equal, excludes, match, strictEqual, test } from '../lib/harness.mjs'

/** Runtime files that ship inside the bundle (contract §1). */
const RUNTIME_FILES = ['index.js', 'mcp-server.mjs', 'lib/git.mjs', 'lib/tools-read.mjs', 'lib/tools-write.mjs']

/** Built-in modules the contract allows (node: prefix required). */
const ALLOWED_BUILTINS = new Set([
  'node:child_process',
  'node:fs',
  'node:fs/promises',
  'node:path',
  'node:os',
  'node:url',
])

/**
 * Collect every import specifier from an ES module source.
 * @param {string} source Module text.
 * @returns {string[]} Specifiers.
 */
function importSpecifiers(source) {
  const specifiers = []
  const patterns = [/from\s+['"]([^'"]+)['"]/g, /import\s+['"]([^'"]+)['"]/g, /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1])
  }
  return [...new Set(specifiers)]
}

/**
 * Strip comments so a static scan only sees executable code (a comment such as
 * "console.log would corrupt the frame" must not be reported as a violation).
 * @param {string} source Module text.
 * @returns {string} Text without comments.
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((line) => {
      if (line.trimStart().startsWith('//')) return ''
      const index = line.indexOf('//')
      if (index > 0) {
        const before = line.slice(0, index)
        // Keep protocol slashes that live inside a string literal.
        if (!/:\s*$/.test(before) && !/['"`]/.test(before.slice(-1))) return before
      }
      return line
    })
    .join('\n')
}

/** Read one shipped file as UTF-8. */
const readRuntime = (relative) => readFileSync(path.join(PLUGIN_DIR, relative), 'utf8')

/** Suite entry point. */
export async function run() {
  const plugin = await import('../../index.js')

  await test('index.js exports the cordis plugin contract (name / inject / apply)', async () => {
    strictEqual(plugin.name, 'dsh-git', 'the plugin must export name = "dsh-git"')
    check(Array.isArray(plugin.inject), 'inject must be an array')
    equal(plugin.inject, ['tools'], 'inject must declare exactly the tools service')
    strictEqual(typeof plugin.apply, 'function', 'apply must be a function')
  })

  await test('apply(ctx) registers all 21 tools, once each, in contract order', async () => {
    const registered = []
    const ctx = {
      tools: {
        register(definition) {
          registered.push(definition)
          return () => {}
        },
      },
    }
    plugin.apply(ctx)
    strictEqual(registered.length, 21, 'apply must register exactly 21 tools')
    equal(registered.map((tool) => tool.name), ALL_TOOL_NAMES, 'registration order must follow the contract (§4 then §5)')
    strictEqual(new Set(registered.map((tool) => tool.name)).size, 21, 'no tool may be registered twice')
  })

  await test('every registered definition passes the contract audit', async () => {
    const registered = []
    plugin.apply({ tools: { register: (definition) => registered.push(definition) } })
    const problems = registered.flatMap((definition) => auditDefinition(definition, { suiteLabel: '[cordis]' }))
    check(problems.length === 0, `cordis-registered definitions violate the contract:\n    - ${problems.join('\n    - ')}`)
  })

  await test('registered definitions do not drift from the shared factories', async () => {
    const registered = []
    plugin.apply({ tools: { register: (definition) => registered.push(definition) } })
    const factory = new Map(allDefinitions.map((definition) => [definition.name, definition]))
    for (const definition of registered) {
      const shared = factory.get(definition.name)
      check(shared !== undefined, `${definition.name} is registered by the plugin but not produced by the shared factory`)
      equal(definition.description, shared.description, `${definition.name}: description drifted from the factory`)
      equal(definition.parameters, shared.parameters, `${definition.name}: parameter schema drifted from the factory`)
      equal(definition.output.schema, shared.output.schema, `${definition.name}: output schema drifted from the factory`)
      equal(definition.presentCall({ path: '/tmp/repo' }), shared.presentCall({ path: '/tmp/repo' }), `${definition.name}: presentCall drifted from the factory`)
    }
  })

  await test('runtime sources use built-in modules only (no @deepseek-ai imports, no external deps)', async () => {
    for (const file of RUNTIME_FILES) {
      const source = stripComments(readRuntime(file))
      const specifiers = importSpecifiers(source)
      for (const specifier of specifiers) {
        const isRelative = specifier.startsWith('./') || specifier.startsWith('../')
        if (isRelative) continue
        check(!specifier.startsWith('@deepseek-ai/'), `${file}: must not import ${specifier} (not present in the profile node_modules)`)
        check(ALLOWED_BUILTINS.has(specifier), `${file}: imports "${specifier}", which is not one of the allowed Node built-ins`)
      }
      excludes(source, 'require(', `${file}: must stay ESM (no require)`)
    }
  })

  await test('runtime sources never spawn a shell and never log to stdout', async () => {
    for (const file of RUNTIME_FILES) {
      const source = stripComments(readRuntime(file))
      excludes(source, 'shell: true', `${file}: must not enable a shell (contract §0)`)
      check(!/\bexecSync\b|\bexecFileSync\b/.test(source), `${file}: must not use synchronous child processes`)
      const childProcessImport = /import\s*\{([^}]*)\}\s*from\s+['"]node:child_process['"]/.exec(source)
      if (childProcessImport !== null) {
        const imported = childProcessImport[1].split(',').map((name) => name.trim()).filter(Boolean)
        equal(imported, ['execFile'], `${file}: node:child_process may only contribute execFile (never exec/spawn with a shell)`)
      }
      check(!/child_process\s*\.\s*exec\b/.test(source), `${file}: must not call child_process.exec`)
      check(!/\bconsole\./.test(source), `${file}: must not use console.* (it would corrupt the MCP stdio frames)`)
      check(/process\.stderr\.write/.test(source) || file !== 'mcp-server.mjs', 'mcp-server.mjs must send diagnostics to stderr only')
    }
  })

  await test('packaging metadata matches the code it ships', async () => {
    const pkg = JSON.parse(readRuntime('package.json'))
    strictEqual(pkg.name, '@local/dsh-git', 'package.json name must be @local/dsh-git')
    strictEqual(pkg.type, 'module', 'the bundle must be ESM (type: module)')
    strictEqual(pkg.private, true, 'the bundle must stay private (not published to the registry)')
    strictEqual(pkg.exports['.'], './index.js', 'the package entry must be index.js')
    strictEqual(pkg.exports['./mcp'], './mcp-server.mjs', 'the ./mcp export must expose the stdio server')
    for (const file of [...RUNTIME_FILES, 'cordis.patch.yml', 'icon.svg']) {
      check(pkg.files.includes(file), `package.json files[] must ship ${file}`)
    }
    match(pkg.description, /git/i, 'the package description must describe the git tool family')

    const patch = readRuntime('cordis.patch.yml')
    contains(patch, "name: '@local/dsh-git'", 'cordis.patch.yml must activate this package')
    contains(patch, 'insert:', 'cordis.patch.yml must insert a plugin row')
    const en = JSON.parse(readRuntime('locale/en.json'))
    const zh = JSON.parse(readRuntime('locale/zh.json'))
    check(typeof en.meta?.title === 'string' && en.meta.title.length > 0, 'locale/en.json must provide a title')
    check(typeof zh.meta?.title === 'string' && /[\u4e00-\u9fff]/.test(zh.meta.title), 'locale/zh.json must provide a Chinese title')
    check(typeof zh.meta?.description === 'string' && /[\u4e00-\u9fff]/.test(zh.meta.description), 'locale/zh.json must provide a Chinese description')
    const icon = readRuntime('icon.svg')
    contains(icon, '<svg', 'icon.svg must be an SVG document')
  })

  await test('mcp-server.mjs exposes SERVER_INFO and startServer with a consistent version', async () => {
    const server = await import('../../mcp-server.mjs')
    strictEqual(typeof server.startServer, 'function', 'mcp-server.mjs must export startServer (the test seam)')
    const pkg = JSON.parse(readRuntime('package.json'))
    strictEqual(server.SERVER_INFO.name, 'dsh-git', 'SERVER_INFO.name must be dsh-git')
    strictEqual(server.SERVER_INFO.version, pkg.version, 'SERVER_INFO.version must match package.json')
  })

  await test('the path parameter description is verbatim-contract in every tool that has one', async () => {
    // git_init's `path` is the directory to CREATE (contract §5), so the
    // canonical "repository path" sentence does not apply to it.
    const withPath = allDefinitions.filter((definition) => definition.parameters.properties.path !== undefined)
    strictEqual(withPath.length, 19, 'every tool except git_repos (uses root) and git_clone (uses url/target) must expose the path parameter')
    const canonical = withPath.filter((definition) => definition.name !== 'git_init')
    strictEqual(canonical.length, 18, '18 tools take an existing repository path')
    for (const definition of canonical) {
      strictEqual(
        definition.parameters.properties.path.description,
        CANONICAL_PATH_DESCRIPTION,
        `${definition.name}: path description must be the canonical contract sentence`,
      )
    }
    const initTool = withPath.find((definition) => definition.name === 'git_init')
    check(/directory/i.test(initTool.parameters.properties.path.description), 'git_init path description must explain that it is the directory to create')
    strictEqual(initTool.parameters.required.includes('path'), true, 'git_init path must be required (contract §5)')
    const repos = allDefinitions.find((definition) => definition.name === 'git_repos')
    strictEqual(repos.parameters.properties.path, undefined, 'git_repos must use root, not path')
    strictEqual(repos.parameters.required[0], 'root', 'git_repos must require root')
  })

  await test('read-only tools never expose a confirm flag and mutating tools keep their kind', async () => {
    for (const definition of allDefinitions) {
      const spec = TOOL_SPEC[definition.name]
      if (spec.destructive !== true) {
        strictEqual(definition.parameters.properties.confirm, undefined, `${definition.name} must not expose confirm`)
      }
      strictEqual(definition.presentCall({}).kind, spec.kind, `${definition.name}: presentCall.kind must be "${spec.kind}"`)
    }
  })
}
