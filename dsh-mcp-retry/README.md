# MCP Retry

Reconnects an MCP server by itself when its session expires. Before, the only
way back was to switch the server off and on in the MCP settings.

## Why

The servers that lose sessions are stateful servers that speak Streamable
HTTP, one of the transports of MCP (Model Context Protocol). Such a server
keeps one session per client, named by the `mcp-session-id` request header, and
forgets every session when it restarts or when a session is idle for too long.
From then on each tool call fails with:

```
Error: MCP tool "devops" failed: CLIENT_HTTP_NOT_IMPLEMENTED: Error POSTing to
endpoint: {"jsonrpc":"2.0","error":{"code":-32000,"message":"Session not
found. Please re-initialize."},"id":53}
```

DSH (DeepSeek Harness) does not recover from this on its own. Its MCP bridge,
the package `@deepseek-ai/dsh-mcp-client`, reconnects only after its transport
closes. The MCP SDK (the `@modelcontextprotocol/client` library that the bridge
is built on) throws an error for a dead session but keeps the transport open,
so the bridge never reconnects. The row of the server in the MCP settings still
shows `active` with its tool count, and every call keeps failing until the row
is toggled or DSH is restarted.

## What it does

The plugin listens to `tools/execute`, the event the DSH tool registry emits
around each tool call, so it sees every call to a tool named
`mcp__<server>__<tool>`, whichever plugin mounted the server. When a call fails
with the bridge's catch-all error code `MCP_REQUEST_FAILED` and the message
says the session is gone, the plugin:

1. Lets the other calls to the same server that are still running finish first,
   so that each of them fails with its own reason.
2. Reconnects the server once. Calls that fail on it meanwhile wait for that one
   recovery instead of starting another. There are two ways to reconnect, and
   the server's row in the MCP settings is called its MCP client row below:
   - **Transport path** (default): the plugin closes the transport of the dead
     session. DSH's MCP client notices the closed transport and runs its own
     reconnect, which opens a new session and registers the tools again. The
     MCP client row is not restarted.
   - **Restart path**: the plugin restarts the MCP client row with its current
     config, using the call `Fiber.restart()` of Cordis, the plugin framework
     of DSH. The plugin takes this path when the transport path did not bring
     the tools back within `nativeGraceMs` (8 seconds by default), or when the
     transport patch is unavailable. A server owned by the shipped MCP manager
     is restarted through `ctx.mcpManager.restart()` instead.
3. Waits until the tool is registered again (at most `reconnectTimeoutMs`,
   30 seconds by default), then fails the call with a message the model can act
   on.

The plugin does not replay the call inside the running model step. The step
admitted the tool definition that failed, and the reconnect registers a new
definition, so the registry would refuse the old one. The model calls the tool
again in its next step.

## What the model sees

A call that hit the expired session fails with this text (verbatim from a live
run):

```
Error: MCP server "mcp-retry-test" rejected the call because its session had
expired (Session not found). The server was reconnected (the MCP client opened
a new session, 567 ms) and its tools are registered again. This call was not
executed: call "mcp__mcp-retry-test__echo" again.
Original error: MCP tool "echo" failed: CLIENT_HTTP_NOT_IMPLEMENTED: Error
POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32000,"message":"Session
not found. Please re-initialize."},"id":2}
```

The next call then succeeds on the new session. Two more cases get their own
explanation instead of a misleading error. Both carry the error code
`MCP_SESSION_RECONNECTED`:

- A call that arrives while the server is reconnecting is not sent. The bridge
  reports it as `MCP_SERVER_UNAVAILABLE`. The plugin replaces that text only
  while a recovery is running.
- A later call of the same step, issued after the tools were registered again,
  is refused by the registry as `unknown tool`. The replacement text says the
  tools were re-registered and asks for a new step.

A recovery that did not restore the tools returns the error code
`MCP_SESSION_RECONNECT_FAILED`, with the reason and the original error.

## Config

Set these fields in the `config` of the plugin row. An unknown field or a wrong
type makes the plugin fail to activate with a message that names the field.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Watch MCP tool calls at all. |
| `nativeReconnect` | `true` | `true` allows the transport path. `false` always restarts the MCP client row. |
| `nativeGraceMs` | `8000` | How long to wait for the transport path before the MCP client row is restarted. |
| `recentMs` | `10000` | How recent the expiry of the transport must be to count for a failing call. |
| `reconnectTimeoutMs` | `30000` | Total wait for the tools of the server to be registered again. |
| `drainTimeoutMs` | `2000` | Wait for the calls still running before the MCP client row is restarted. |
| `closeGraceMs` | `1500` | Wait for the HTTP requests still in flight before the transport is closed. |
| `cooldownMs` | `60000` | Minimum time between two automatic recoveries of one server when the server answered no other call in between. |
| `patterns` | `[]` | Extra regular expressions (regex sources) that count as "session invalid". |
| `replacePatterns` | `false` | `true` uses only `patterns` instead of adding them to the built-in list. |

The built-in list matches `Session not found`, `session expired`,
`session terminated`, `invalid session`, `Mcp-Session-Id header required`, and
the error code `-32001` of JSON-RPC, the message format of MCP. An ordinary
tool error, a timeout, or a closed connection never counts as an expired
session: their outcome is unknown, and a second call could run the tool twice.

The cooldown stops a server that keeps losing its session from being restarted
once per failing call. Any other answer from the server (a success or a tool
error) ends the cooldown early.

## Limits

- The transport patch wraps the public `send` method of the SDK class
  `StreamableHTTPClientTransport` and uses nothing else of the SDK. When the
  import fails or the class changes, the plugin logs why and uses the restart
  path.
- A server whose MCP client row sets the client option
  `reconnect.enabled: false` does not reconnect after its transport closes.
  The plugin restarts the row after `nativeGraceMs`.
- A server that is neither an MCP client row nor owned by the shipped MCP
  manager cannot be reconnected. The call then fails with
  `MCP_SESSION_RECONNECT_FAILED`.
- Servers over stdio, the transport that runs a local command, have no session
  and are not affected.

## Verify

Unit tests (Node.js 22 or later, because the tests use `Promise.withResolvers`;
no dependencies; no DSH profile needed):

```
node dsh-mcp-retry/test/run-all.mjs
```

For a live check against a running DSH, start the bundled test server. It
reproduces the failure shown above and forgets its sessions on request:

```
node dsh-mcp-retry/test/lib/serve.mjs 39217
curl -X POST http://127.0.0.1:39217/__control/drop
```

In DSH, add `http://127.0.0.1:39217/mcp` as a Streamable HTTP server on a free
MCP slot, call its `echo` tool, drop the sessions, and call the tool again.
Remove the slot afterwards.

Checked on 2026-11-30 with DSH 0.2.3-alpha.2 (desktop profile, Node 24.10.0):

- Unit tests: 57 tests and 242 assertions pass.
- Without the plugin, two consecutive calls after the drop failed with the raw
  error shown above, and nothing recovered.
- With the plugin, the failing call returned the reconnect message after
  567–574 ms through the transport path, and after 13 ms through the restart
  path (`nativeReconnect: false`). The next call succeeded each time, on a new
  session id.
- Two calls issued in one step after the drop: the first reconnected the
  server, the second got the "re-registered" explanation, and a later call
  succeeded.
- A fresh connection test to the production server (19 tools) succeeded with
  the transport patch active.

Not checked: the icon as Plugin Manager renders it (there was no browser
control during the check), the programmatic tool-calling mode (`run_code`),
and the session-loss wordings of servers other than the one above.

## Files

| File | Purpose |
| --- | --- |
| `index.js` | Host: config validation, the `tools/execute` wrapper, installation of the transport patch. |
| `lib/classify.js` | Which failures mean "session expired"; the results the model sees. |
| `lib/entries.js` | Finds the MCP client row or the MCP manager that owns a server. |
| `lib/recovery.js` | One recovery per server: the two ways to reconnect, the cooldown, waiting for the tools. |
| `lib/transport-patch.js` | Closes the transport of an expired session after the failed requests were reported. |
| `cordis.patch.yml` | Inserts the plugin row. |
| `locale/*.json` | Plugin Manager display metadata. |
| `icon.svg` | Plugin artwork. |
| `test/` | Unit tests and the stateful test MCP server. |
