/**
 * Per-server recovery coordinator.
 *
 * One outage on one server is handled by one recovery task; every tool call
 * that fails on that server joins it instead of starting another reconnect.
 * A recovery first waits for the MCP client's own supervisor, which already
 * reconnects with backoff when its transport closes (the transport patch
 * closes it), and otherwise restarts the MCP client entry with its current
 * config. Each caller then waits for its own tool to be registered again.
 *
 * The coordinator never replays a call: the model step admitted the tool
 * definition that failed, and the reconnect registers a new one, so the
 * wrapper returns an error that tells the model to call the tool again.
 *
 * @module @local/dsh-mcp-retry/recovery
 */
import { reconnectNotice, reconnectedResult, reconnectFailedResult } from './classify.js'
import { findServerHandle, listMcpEntries } from './entries.js'

/** How often a waiter re-checks the registry between `tools/change` events. */
const POLL_MS = 250

/** How often the drain step re-checks in-flight calls. */
const DRAIN_POLL_MS = 20

/**
 * Sleep. The timer keeps the process alive: a pending recovery is real work.
 * @param {number} ms Delay.
 * @returns {Promise<void>} Resolved after the delay.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Readable one-line diagnostic of a thrown value.
 * @param {unknown} error Thrown value.
 * @returns {string} Message.
 */
export function describeError(error) {
  if (error instanceof Error) return error.message === '' ? error.name : error.message
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

/**
 * The reason a caller cancelled.
 * @param {AbortSignal} signal Caller cancellation.
 * @returns {unknown} The signal's reason, or an `AbortError`.
 */
function abortReason(signal) {
  if (signal.reason !== undefined) return signal.reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Await a promise, or reject as soon as the caller cancels.
 * @param {Promise<unknown>} promise Work that keeps running regardless.
 * @param {AbortSignal|undefined} signal Caller cancellation.
 * @returns {Promise<unknown>} The promise's value.
 */
function settle(promise, signal) {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * Create the coordinator for one plugin instance.
 * @param {object} options Coordinator inputs.
 * @param {object} options.ctx Host context with the tool registry.
 * @param {object} options.config Resolved plugin config.
 * @param {() => (object|undefined)} options.getPatch Reads the installed transport patch, which loads after the plugin starts.
 * @param {{info: Function, warn: Function, error: Function}} options.log Diagnostic sink.
 * @param {() => number} options.clock Milliseconds source, replaceable in tests.
 * @returns {object} The coordinator.
 */
export function createRecovery({ ctx, config, getPatch = () => undefined, log, clock = () => Date.now() }) {
  /** server → the recovery task every failing call on that server joins. */
  const active = new Map()
  /** server → when its last automatic recovery finished. */
  const lastRecoveryAt = new Map()
  /** server → the server answered a call since its last automatic recovery. */
  const healthy = new Map()
  /** server → calls currently inside a tool body. */
  const inflight = new Map()

  /**
   * Count one call as inside a tool body.
   * @param {string} server MCP server name.
   */
  function enter(server) {
    inflight.set(server, (inflight.get(server) ?? 0) + 1)
  }

  /**
   * Count one call as left its tool body.
   * @param {string} server MCP server name.
   */
  function exit(server) {
    const left = (inflight.get(server) ?? 1) - 1
    if (left <= 0) inflight.delete(server)
    else inflight.set(server, left)
  }

  /**
   * Record that the server still answers calls, which re-arms automatic restarts.
   * @param {string} server MCP server name.
   */
  function markHealthy(server) {
    healthy.set(server, true)
  }

  /**
   * Whether an automatic restart is acceptable for the server right now.
   *
   * A server that keeps losing its session must not be restarted once per
   * failing call. After a recovery, the next one needs either another answer
   * from the server in between or a full cooldown period.
   * @param {string} server MCP server name.
   * @returns {boolean} True when a new recovery may start.
   */
  function restartAllowed(server) {
    const last = lastRecoveryAt.get(server)
    if (last === undefined) return true
    if (healthy.get(server) === true) return true
    return clock() - last >= config.cooldownMs
  }

  /**
   * The tool's current definition once it differs from the one that failed.
   * @param {string} name Public tool name.
   * @param {unknown} scope Calling agent.
   * @param {object|undefined} failedDef Definition that executed the failed call.
   * @returns {object|undefined} The re-registered definition, or undefined.
   */
  function currentDefinition(name, scope, failedDef) {
    let current
    try {
      current = ctx.tools.get(name, scope)
    } catch {
      return undefined
    }
    if (current === undefined) return undefined
    return failedDef === undefined || current !== failedDef ? current : undefined
  }

  /**
   * Wait until a probe returns a value, the time is up, or the caller cancels.
   * @param {() => unknown} probe Readiness check.
   * @param {number} timeoutMs Budget.
   * @param {AbortSignal|undefined} signal Caller cancellation.
   * @returns {Promise<unknown>} The probe's value, or undefined on timeout.
   */
  function waitFor(probe, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      let off
      let timer
      let poll
      const cleanup = () => {
        try { off?.() } catch { /* a listener that is already gone */ }
        clearTimeout(timer)
        clearInterval(poll)
        signal?.removeEventListener('abort', onAbort)
      }
      const finish = (settleFn, value) => {
        cleanup()
        settleFn(value)
      }
      const check = () => {
        let value
        try {
          value = probe()
        } catch {
          value = undefined
        }
        if (value !== undefined && value !== false) finish(resolve, value)
      }
      const onAbort = () => finish(reject, abortReason(signal))
      if (signal?.aborted) return onAbort()
      try {
        off = ctx.on('tools/change', check)
      } catch {
        off = undefined
      }
      timer = setTimeout(() => finish(resolve, undefined), Math.max(0, timeoutMs))
      poll = setInterval(check, POLL_MS)
      check()
    })
  }

  /**
   * Let sibling calls on the same server finish before the client is restarted.
   *
   * Those calls are on the same dead session and fail on their own with the
   * real reason; restarting under them would abort them and report
   * "connection closed" instead.
   * @param {string} server MCP server name.
   * @param {number} timeoutMs Budget.
   * @returns {Promise<void>} Resolved when none are left or the budget is spent.
   */
  async function drain(server, timeoutMs) {
    const deadline = clock() + timeoutMs
    while ((inflight.get(server) ?? 0) > 0 && clock() < deadline) await sleep(DRAIN_POLL_MS)
  }

  /**
   * Run one recovery for a server.
   * @param {string} server MCP server name.
   * @param {() => unknown} probe The first caller's readiness check.
   * @param {{evidence: string}} failure The session-invalid failure.
   * @returns {Promise<{how: string, ms: number, error?: unknown}>} How far the recovery got.
   */
  async function runRecovery(server, probe, failure) {
    const startedAt = clock()
    const patch = getPatch()
    const url = listMcpEntries(ctx).find((item) => item.serverName === server)?.url
    if (patch?.installed === true && patch.recentlyExpired(url, config.recentMs) !== undefined) {
      log.info(`mcp-retry: ${server}: session expired (${failure.evidence}); the MCP client is reconnecting on its own`)
      const back = await waitFor(probe, config.nativeGraceMs)
      if (back !== undefined) return { how: 'native', ms: clock() - startedAt }
      log.warn(`mcp-retry: ${server}: tools were not back within ${config.nativeGraceMs} ms; restarting the MCP client`)
    } else {
      log.warn(`mcp-retry: ${server}: session expired (${failure.evidence}); restarting the MCP client`)
    }
    await drain(server, config.drainTimeoutMs)
    const handle = findServerHandle(ctx, server)
    if (handle === undefined) {
      log.error(`mcp-retry: ${server}: no MCP client entry or manager in this profile owns the server; cannot reconnect`)
      return { how: 'none', ms: clock() - startedAt }
    }
    try {
      if (handle.kind === 'entry') {
        if (handle.entry.fiber === undefined) throw new Error('the MCP client entry has no running plugin fiber')
        await handle.entry.fiber.restart()
      } else {
        await handle.manager.restart(server)
      }
      return { how: 'restart', ms: clock() - startedAt }
    } catch (error) {
      log.error(`mcp-retry: ${server}: restarting the MCP client failed: ${describeError(error)}`)
      return { how: 'restart', ms: clock() - startedAt, error }
    }
  }

  /**
   * Human-readable description of how a server came back.
   * @param {{how: string}} outcome Recovery outcome.
   * @returns {string} Description.
   */
  function describeHow(outcome) {
    if (outcome.how === 'native') return 'the MCP client opened a new session'
    if (outcome.how === 'restart') return 'the MCP client was restarted'
    return 'a new session was established'
  }

  /**
   * Recover the server behind one failed MCP call and build the result the
   * model should see.
   * @param {object} request The failed call.
   * @param {string} request.server MCP server name.
   * @param {string} request.toolName Public tool name.
   * @param {unknown} request.scope Calling agent.
   * @param {object|undefined} request.failedDef Definition that executed the call.
   * @param {{kind: string, evidence?: string}} request.failure Classified failure.
   * @param {object} request.original The result the tool produced.
   * @param {AbortSignal|undefined} request.signal Caller cancellation.
   * @returns {Promise<{result: object}|undefined>} A replacement result, or undefined to keep the original.
   */
  async function handle({ server, toolName, scope, failedDef, failure, original, signal }) {
    const probe = () => currentDefinition(toolName, scope, failedDef)
    const running = active.get(server)
    if (failure.kind !== 'session-invalid') {
      // These calls only change meaning while the server is known to be coming
      // back, or when its tools were replaced while the step was running.
      if (running === undefined) {
        if (failure.kind === 'unknown-tool') {
          // The step admitted the definition that a reconnect replaced, so the
          // registry refuses the call although the tool exists again.
          if (currentDefinition(toolName, scope, failedDef) === undefined) return undefined
          return {
            result: reconnectNotice(
              `MCP server "${server}" re-registered its tools while this step was running (for example after a reconnect), `
              + `so this step can no longer call "${toolName}". This call was not executed: call the tool again in a new step.`,
              original,
            ),
          }
        }
        return undefined
      }
      const joinedAt = clock()
      await settle(running, signal)
      if (probe() === undefined) return undefined
      const cause = failure.kind === 'unavailable'
        ? `MCP server "${server}" was reconnecting and did not accept this call.`
        : `MCP server "${server}" was reconnecting, so its tools were momentarily unregistered.`
      return {
        result: reconnectedResult({
          server, toolName, cause, how: 'a new session was established', waitedMs: clock() - joinedAt, original,
        }),
      }
    }

    const startedAt = clock()
    let task = running
    if (task === undefined && restartAllowed(server)) {
      const recovery = runRecovery(server, probe, failure)
      task = recovery.finally(() => {
        active.delete(server)
        lastRecoveryAt.set(server, clock())
        healthy.delete(server)
      })
      active.set(server, task)
      // The recovery's own rejection is reported by every awaiter; mark it handled for the stored reference.
      task.catch(() => {})
    }
    if (task === undefined) {
      const since = Math.round(clock() - (lastRecoveryAt.get(server) ?? startedAt))
      log.warn(`mcp-retry: ${server}: session expired again ${since} ms after the last automatic reconnect; leaving the error to the caller`)
      return {
        result: reconnectFailedResult({
          server,
          toolName,
          evidence: failure.evidence,
          waitedMs: 0,
          reason: `an automatic reconnect ran ${since} ms ago and the server has not answered any other call since (cooldown ${config.cooldownMs} ms)`,
          original,
        }),
      }
    }

    let outcome
    try {
      outcome = await settle(task, signal)
    } catch (error) {
      // A cancelled caller keeps the pipeline's own cancellation outcome; an
      // unexpected recovery failure is reported like any other failed reconnect.
      if (signal?.aborted === true) throw error
      log.error(`mcp-retry: ${server}: recovery failed: ${describeError(error)}`)
      outcome = { how: 'restart', error }
    }
    const elapsed = clock() - startedAt
    const back = probe() ?? (config.reconnectTimeoutMs - elapsed > 0
      ? await waitFor(probe, config.reconnectTimeoutMs - elapsed, signal)
      : undefined)
    const waitedMs = clock() - startedAt
    if (back !== undefined) {
      log.info(`mcp-retry: ${server}: reconnected (${outcome.how}, ${waitedMs} ms); "${toolName}" is registered again`)
      return {
        result: reconnectedResult({
          server,
          toolName,
          cause: `MCP server "${server}" rejected the call because its session had expired (${failure.evidence}).`,
          how: describeHow(outcome),
          waitedMs,
          original,
        }),
      }
    }
    const reason = outcome.error !== undefined
      ? `restarting its MCP client failed: ${describeError(outcome.error)}`
      : outcome.how === 'none'
        ? 'no MCP client entry or manager in this profile owns the server'
        : 'its tools were not registered again'
    log.error(`mcp-retry: ${server}: reconnection did not restore the tools within ${waitedMs} ms: ${reason}`)
    return {
      result: reconnectFailedResult({ server, toolName, evidence: failure.evidence, waitedMs, reason, original }),
    }
  }

  return { enter, exit, markHealthy, handle }
}
