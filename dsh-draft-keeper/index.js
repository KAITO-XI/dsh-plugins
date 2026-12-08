/**
 * Host half of the Draft Keeper bundle.
 *
 * The behavior lives entirely in the browser: `client.js` mirrors the unsent
 * draft of a not-yet-started Session per workspace and seeds it back into an
 * empty composer. Nothing runs on the Host, so this module only owns the
 * bundle row.
 *
 * @module @local/dsh-draft-keeper
 */

/** @param {object} _ctx - Host plugin context (unused). */
export function apply(_ctx) {}
