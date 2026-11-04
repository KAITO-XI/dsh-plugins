/**
 * Suite 01 — tool-definition compliance.
 *
 * Independent check (the implementers' own `scratch/*` self-tests are not
 * trusted): the shipped definitions are audited against the contract table in
 * `test/lib/spec.mjs`, and the audit itself is validated with negative controls
 * so a vacuous "everything passes" auditor cannot slip through. Finally every
 * one of the 21 `execute` implementations is invoked against a real repository
 * to prove it returns a non-empty string.
 *
 * @module test/suites/01-definitions
 */
import { existsSync } from 'node:fs'
import path from 'node:path'

import { TMP_DIR, commitAll, git, makeRepo, mkdir, writeFile } from '../lib/env.mjs'
import { allDefinitions, callTool, check, contains, equal, excludes, match, notMatch, strictEqual, test } from '../lib/harness.mjs'
import {
  ALL_TOOL_NAMES,
  CONFIRM_TOOLS,
  READ_TOOL_NAMES,
  TOOL_SPEC,
  WRITE_TOOL_NAMES,
  auditDefinition,
} from '../lib/spec.mjs'

/**
 * Build one repository rich enough to invoke all 21 tools once.
 * @returns {{ repo: string, bare: string, worktree: string, cloneTarget: string, initTarget: string, mergable: string }}
 */
function buildKitchenSink() {
  const root = mkdir(TMP_DIR, '01-kitchen')
  const repo = makeRepo(path.join(root, 'repo'))
  writeFile(repo, 'README.md', '# kitchen sink\n\n用于验证 21 个 git 工具。\n')
  writeFile(repo, 'src/app.js', 'export const value = 1\n')
  writeFile(repo, '中文目录/说明.txt', '中文内容一行\n')
  commitAll(repo, '初始提交：工具箱夹具')

  git(repo, ['branch', 'feature'])
  git(repo, ['tag', 'v1.0'])
  git(repo, ['tag', '-a', 'v1.1', '-m', 'annotated fixture tag'])

  // A local bare remote with a real branch, so fetch/push/clone are真实网络行为
  // without touching any external host.
  const bare = mkdir(root, 'remote.git')
  git(bare, ['init', '--bare', '-b', 'main'])
  git(repo, ['remote', 'add', 'origin', bare])
  git(repo, ['push', '--set-upstream', 'origin', 'main'])

  // One stash entry and one dirty tracked file.
  writeFile(repo, 'src/app.js', 'export const value = 2\n')
  git(repo, ['stash', 'push', '-m', 'wip fixture'])
  writeFile(repo, 'src/app.js', 'export const value = 3\n')
  writeFile(repo, '未跟踪.txt', 'untracked\n')

  // A merge branch that conflicts with main on the same line.
  git(repo, ['checkout', '-b', 'merge-me', 'main'])
  writeFile(repo, 'README.md', '# kitchen sink\n\n冲突行来自 merge-me\n')
  git(repo, ['commit', '-am', 'merge-me: 修改冲突行'])
  git(repo, ['checkout', 'main'])
  writeFile(repo, 'README.md', '# kitchen sink\n\n冲突行来自 main\n')
  git(repo, ['commit', '-am', 'main: 修改冲突行'])

  // A linked worktree (git_worktrees must report two entries).
  const worktree = path.join(root, 'linked-worktree')
  git(repo, ['worktree', 'add', '-b', 'worktree-branch', worktree])

  return {
    repo,
    bare,
    worktree,
    cloneTarget: path.join(root, 'clone-target'),
    initTarget: path.join(root, 'init-target'),
    mergable: 'merge-me',
  }
}

/** Suite entry point. */
export async function run() {
  const fixture = buildKitchenSink()

  await test('read-only factory returns the 9 contract tools in contract order', async () => {
    const { rawReadTools } = await import('../lib/harness.mjs')
    equal(rawReadTools.map((tool) => tool.name), READ_TOOL_NAMES, 'createReadTools() must expose exactly the 9 read-only tools in contract §4 order')
  })

  await test('write factory returns the 12 contract tools in contract order', async () => {
    const { rawWriteTools } = await import('../lib/harness.mjs')
    equal(rawWriteTools.map((tool) => tool.name), WRITE_TOOL_NAMES, 'createWriteTools() must expose exactly the 12 write tools in contract §5 order')
  })

  await test('the 21 definitions are unique and complete', async () => {
    equal(allDefinitions.length, 21, 'there must be exactly 21 tool definitions')
    const names = allDefinitions.map((tool) => tool.name)
    equal([...names].sort(), [...ALL_TOOL_NAMES].sort(), 'the 21 tool names must equal the contract set (no additions, no omissions)')
    strictEqual(new Set(names).size, names.length, 'tool names must be globally unique')
    for (const name of names) {
      check(name.startsWith('git_'), `tool name "${name}" must start with git_`)
    }
  })

  await test('every definition satisfies the contract schema and presentation rules', async () => {
    const problems = allDefinitions.flatMap((definition) => auditDefinition(definition))
    // One aggregated assertion, so the failure message lists every offending tool.
    check(problems.length === 0, `definitions violate the contract:\n    - ${problems.join('\n    - ')}`)
  })

  await test('the definition auditor rejects broken definitions (negative control)', async () => {
    const original = allDefinitions[0]
    const clone = (mutate) => {
      const copy = {
        ...original,
        parameters: JSON.parse(JSON.stringify(original.parameters)),
        output: { ...original.output },
      }
      mutate(copy)
      return copy
    }
    const unsupportedKeyword = clone((copy) => { copy.parameters.properties.path.pattern = '^x' })
    check(auditDefinition(unsupportedKeyword).some((problem) => problem.includes('forbidden JSON Schema keyword')), 'auditor must flag unsupported JSON Schema keywords')

    const badRequired = clone((copy) => { copy.parameters.required = ['ghost'] })
    check(auditDefinition(badRequired).some((problem) => problem.includes('required')), 'auditor must flag required keys without a property schema')

    const badKind = clone((copy) => { copy.presentCall = () => ({ card: 'generic', title: 'x', kind: 'other' }) })
    check(auditDefinition(badKind).some((problem) => problem.includes('presentCall.kind')), 'auditor must flag a wrong presentCall.kind')

    const badOutput = clone((copy) => { copy.output = { schema: { type: 'number' }, render: () => [] } })
    check(auditDefinition(badOutput).length > 0, 'auditor must flag a wrong output projection')
  })

  await test('destructive tools declare confirm and document it in the description', async () => {
    equal(CONFIRM_TOOLS.length, 9, 'contract lists 9 tools with destructive variants')
    for (const name of CONFIRM_TOOLS) {
      const definition = allDefinitions.find((tool) => tool.name === name)
      check(definition.parameters.properties.confirm?.type === 'boolean', `${name} must declare a boolean confirm property`)
      match(definition.description, /(?:requires|needs) confirm: true/i, `${name} description must tell the model that confirm: true is required`)
      strictEqual(TOOL_SPEC[name].kind, 'other', `${name} must be presented as kind "other"`)
    }
    for (const name of ['git_status', 'git_diff', 'git_log', 'git_show', 'git_blame', 'git_grep', 'git_rev_parse', 'git_repos', 'git_worktrees']) {
      const definition = allDefinitions.find((tool) => tool.name === name)
      strictEqual(definition.parameters.properties.confirm, undefined, `${name} is read-only and must not expose confirm`)
      strictEqual(definition.presentCall({}).kind, 'read', `${name} must be presented as kind "read"`)
    }
  })

  await test('the factories are deterministic and return independent instances', async () => {
    const readA = (await import('../../lib/tools-read.mjs')).createReadTools()
    const readB = (await import('../../lib/tools-read.mjs')).createReadTools()
    equal(readA.map((tool) => tool.name), readB.map((tool) => tool.name), 'two factory calls must expose the same names')
    check(readA[0] !== readB[0], 'two factory calls must return fresh definition objects (no shared mutable state)')
    equal(readA[0].parameters, readB[0].parameters, 'parameter schemas must be stable across calls')
  })

  await test('every one of the 21 tools executes and returns a non-empty string', async () => {
    const repo = fixture.repo
    const outputs = new Map()

    // Read-only tools first (nothing is mutated).
    outputs.set('git_status', await callTool('git_status', { path: repo }))
    outputs.set('git_diff', await callTool('git_diff', { path: repo }))
    outputs.set('git_log', await callTool('git_log', { path: repo, count: 5 }))
    outputs.set('git_show', await callTool('git_show', { path: repo, ref: 'HEAD' }))
    outputs.set('git_blame', await callTool('git_blame', { path: repo, file: 'README.md' }))
    outputs.set('git_grep', await callTool('git_grep', { path: repo, pattern: 'value' }))
    outputs.set('git_rev_parse', await callTool('git_rev_parse', { path: repo }))
    outputs.set('git_repos', await callTool('git_repos', { root: fixture.repo }))
    outputs.set('git_worktrees', await callTool('git_worktrees', { path: repo }))

    // Listing variants of the action-based write tools.
    outputs.set('git_branch', await callTool('git_branch', { path: repo, action: 'list' }))
    outputs.set('git_tag', await callTool('git_tag', { path: repo, action: 'list' }))
    outputs.set('git_stash', await callTool('git_stash', { path: repo, action: 'list' }))
    outputs.set('git_remote', await callTool('git_remote', { path: repo, action: 'list' }))

    // Mutating tools.
    outputs.set('git_stage', await callTool('git_stage', { path: repo, all: true }))
    outputs.set('git_commit', await callTool('git_commit', { path: repo, message: '工具箱：提交所有变更' }))
    outputs.set('git_checkout', await callTool('git_checkout', { path: repo, ref: 'main' }))
    outputs.set('git_reset', await callTool('git_reset', { path: repo, mode: 'mixed' }))
    outputs.set('git_sync', await callTool('git_sync', { path: repo, action: 'fetch' }))
    outputs.set('git_clone', await callTool('git_clone', { url: fixture.bare, target: fixture.cloneTarget }))
    outputs.set('git_init', await callTool('git_init', { path: fixture.initTarget }))

    // git_merge: produce a real conflict, report it, then abort.
    outputs.set('git_merge', await callTool('git_merge', { path: repo, action: 'start', ref: fixture.mergable }))
    contains(outputs.get('git_merge'), 'conflicts in 1 file(s)', 'git_merge must report conflicts instead of throwing')
    await callTool('git_merge', { path: repo, action: 'abort' })

    equal(outputs.size, 21, 'all 21 tools must have produced output')
    for (const [name, text] of outputs) {
      check(typeof text === 'string' && text.trim() !== '', `${name} must return a non-empty string`)
      check(text.length < 400000, `${name} output must stay inside the hard char ceiling`)
    }
    // Representative structural checks (not "contains a word" smoke).
    check(/^repo: /m.test(outputs.get('git_status')), 'git_status output must have a "repo:" first line')
    check(/^diff: worktree/m.test(outputs.get('git_diff')), 'git_diff output must start with a "diff: <mode>" summary line')
    check(/^log: HEAD · \d+ commit\(s\)$/m.test(outputs.get('git_log')), 'git_log must report the commit count')
    check(/^branches: \d+$/m.test(outputs.get('git_branch')), 'git_branch list must report the branch count')
    check(/^tags: \d+$/m.test(outputs.get('git_tag')), 'git_tag list must report the tag count')
    check(/^remotes: \d+$/m.test(outputs.get('git_remote')), 'git_remote list must report the remote count')
    check(/^worktrees: 2$/m.test(outputs.get('git_worktrees')), 'git_worktrees must see the linked worktree')
    check(/^initialized /m.test(outputs.get('git_init')), 'git_init must report the initialized path')
    check(/^cloned /m.test(outputs.get('git_clone')), 'git_clone must report the clone result')
    check(existsSync(path.join(fixture.cloneTarget, '.git')), 'git_clone must create a real repository')
    check(existsSync(path.join(fixture.initTarget, '.git')), 'git_init must create a real repository')
    notMatch(outputs.get('git_remote'), /\/\/[^/@\s:]+:[^/@\s]+@/, 'git_remote list must not leak credentials')
  })
}
