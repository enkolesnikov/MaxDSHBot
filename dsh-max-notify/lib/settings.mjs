/**
 * Safe settings overlay for dsh-max-notify.
 *
 * Host-only JSON surface (consumed by the DSH client page):
 *   GET  /max-notify/settings.json  → { ok, values, status, version }
 *   POST /max-notify/settings.json  → validated overlay saved to JSON
 *
 * Authentication is handled by the host before `createSettingsApi` is called
 * (see the webServer route registration in index.js); this module never sees secrets.
 * Only the allowlisted, non-secret preferences in SETTINGS_KEYS are editable.
 * The overlay lives outside the repository (for example
 * `$DSH_HOME/max-notify/config.json`), is written atomically, always gets mode
 * 0600 and its directory is forced to 0700 (see `lib/fs-safe.mjs`). Secrets (bot
 * token, API keys) never pass through this module.
 *
 * Versioned on-disk format:
 *
 *   { "version": 1, "values": { <allowlisted keys> }, "unknown": { <preserved> } }
 *
 * Legacy releases wrote the bare values map (`{ "mode": "errors", ... }`), which
 * still loads unchanged. The overlay is the only plugin-owned document that
 * survives upgrades and may be edited by hand, so keys this release does not
 * know are never interpreted but are carried over verbatim on the next save —
 * an upgrade, or a downgrade of the plugin, must not destroy them. A file with
 * a newer (or unparseable) `version` is preserved and never overwritten.
 */
import { chmodSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensurePrivateDir, writePrivateFile } from './fs-safe.mjs'
import { SETTINGS_DEFAULTS, SETTINGS_KEYS, coerceValue } from './settings-validate.mjs'

// The rule table and validators live in the pure `settings-validate.mjs` module
// so `lib/config.mjs` (private profile) applies exactly the same rules as this
// overlay. Re-exported here because the GUI/integration imports them from here.
export { SETTINGS_DEFAULTS, SETTINGS_KEYS }

export const SETTINGS_JSON_PATH = '/max-notify/settings.json'

/** Maximum accepted JSON body for POST, in bytes. */
export const SETTINGS_BODY_LIMIT = 64 * 1024

/**
 * On-disk schema version of the settings overlay. Bump it only when the meaning
 * of a stored value changes or the envelope shape changes incompatibly: older
 * releases must keep reading new files (they cannot), so a bump is reserved for
 * genuinely incompatible formats. Files with a higher version are never
 * interpreted or overwritten by this release.
 */
export const SETTINGS_SCHEMA_VERSION = 1

/** Keys owned by the versioned envelope; everything else is preserved verbatim. */
const ENVELOPE_KEYS = new Set(['version', 'values', 'unknown'])

/** Keys that must never be copied from parsed JSON (`__proto__` pollution guard). */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Resolve the overlay path: explicit config path, or `$DSH_HOME/max-notify/config.json`. */
export function resolveSettingsFile(config = {}) {
  if (typeof config.settingsFile === 'string' && config.settingsFile.trim() !== '') return config.settingsFile
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'max-notify', 'config.json')
}

/**
 * Validate and coerce a partial settings patch.
 *
 * Known keys are validated and type-coerced (`"true"` → `true`, `"4"` → `4`).
 * Unknown keys are never copied and are reported in `ignored`; they do not make
 * the patch invalid. `ok` is false only when at least one allowlisted key has an
 * invalid value, while `values` still contains the valid keys of the patch.
 *
 * @param {unknown} patch
 * @returns {{ok: boolean, values: object, errors: string[], ignored: string[]}}
 */
export function sanitizeSettingsPatch(patch) {
  const values = {}
  const errors = []
  const ignored = []
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, values, errors: ['patch must be a JSON object'], ignored }
  }
  for (const key of Object.keys(patch)) {
    if (!Object.hasOwn(SETTINGS_KEYS, key)) {
      ignored.push(`unknown setting "${key}" ignored`)
      continue
    }
    try {
      values[key] = coerceValue(SETTINGS_KEYS[key], patch[key])
    } catch (error) {
      errors.push(`${key}: ${error?.message || String(error)}`)
    }
  }
  return { ok: errors.length === 0, values, errors, ignored }
}

/** A JSON object (not `null` and not an array). */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Copy own JSON fields, skipping names that could pollute the prototype chain. */
function copyPreserved(target, source) {
  if (!isPlainObject(source)) return target
  for (const [key, value] of Object.entries(source)) {
    if (UNSAFE_KEYS.has(key)) continue
    target[key] = value
  }
  return target
}

/**
 * Parse the overlay file without destroying anything.
 *
 * Three shapes are recognized:
 *  - legacy plain `{ key: value }` (written by every release before 1.13);
 *  - the current envelope `{ version, values, unknown }`;
 *  - anything with an unsupported `version`, which is reported as `future` and
 *    must never be written back (the file may belong to a newer release).
 *
 * Unknown keys of the legacy root / versioned `values` map are collected in
 * `unknown`; unknown top-level fields of a versioned file are collected in
 * `extras` so they keep their original position. Missing/corrupt files yield
 * empty data. The file itself is never modified here.
 *
 * @returns {{values: object, unknown: object, extras: object, version: unknown, future: boolean}}
 */
function readOverlay(file) {
  const empty = { values: {}, unknown: {}, extras: {}, version: undefined, future: false }
  if (typeof file !== 'string' || file === '') return empty
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return empty
  }
  if (!isPlainObject(parsed)) return empty

  if (!Object.hasOwn(parsed, 'version')) {
    // Legacy plain overlay: the root object is the values map.
    const unknown = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (UNSAFE_KEYS.has(key) || Object.hasOwn(SETTINGS_KEYS, key)) continue
      unknown[key] = value
    }
    return { values: sanitizeSettingsPatch(parsed).values, unknown, extras: {}, version: undefined, future: false }
  }

  const version = parsed.version
  // A marker that is not a positive integer ("v3", null, 1.5…) means this release
  // cannot know what the file means: treat it exactly like a future version.
  if (!Number.isInteger(version) || version < 1 || version > SETTINGS_SCHEMA_VERSION) {
    return { ...empty, version, future: true }
  }
  // A malformed v1 envelope is refused as well instead of being partially read
  // and then rewritten: that is how unknown data would get destroyed.
  const malformed =
    (parsed.values !== undefined && !isPlainObject(parsed.values)) ||
    (parsed.unknown !== undefined && !isPlainObject(parsed.unknown))
  if (malformed) return { ...empty, version, future: true }

  const rawValues = parsed.values ?? {}
  const unknown = copyPreserved({}, parsed.unknown)
  for (const [key, value] of Object.entries(rawValues)) {
    if (UNSAFE_KEYS.has(key) || Object.hasOwn(SETTINGS_KEYS, key) || Object.hasOwn(unknown, key)) continue
    unknown[key] = value
  }
  const extras = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (ENVELOPE_KEYS.has(key) || UNSAFE_KEYS.has(key)) continue
    extras[key] = value
  }
  return {
    values: sanitizeSettingsPatch(rawValues).values,
    unknown,
    extras,
    version,
    future: false,
  }
}

/**
 * Read the settings overlay. A missing file, invalid JSON or a non-object root
 * yields `{}`; only allowlisted valid values are returned. Unknown keys and
 * envelope metadata are not interpreted here but stay in the file, where
 * {@link saveSettings} carries them over to the next write. A file written by a
 * newer schema version is not interpreted either (this release cannot know what
 * its values mean) and is never overwritten.
 */
export function loadSettings(file) {
  return readOverlay(file).values
}

/**
 * Persist the overlay atomically (tmp file + rename) with mode 0600. Only
 * allowlisted valid keys are written; invalid values make the call throw rather
 * than silently overwrite the file with a partial patch.
 *
 * The current envelope is always written, but data this release does not own is
 * preserved: unknown keys of a legacy overlay, unknown keys inside `values` and
 * unknown top-level fields of a versioned overlay are copied back verbatim. If
 * the stored file has a newer/unknown schema version the save is a no-op that
 * throws (`error.code === 'SETTINGS_FUTURE_VERSION'`) and the file is left
 * byte-for-byte intact.
 *
 * @param {string} file overlay path
 * @param {unknown} values allowlisted values (the whole values map, not a patch)
 * @param {{logger?: {warn?: Function}}} [options]
 * @returns {object} the sanitized values that were written.
 */
export function saveSettings(file, values, { logger } = {}) {
  if (typeof file !== 'string' || file.trim() === '') throw new TypeError('settings file path is required')
  const sanitized = sanitizeSettingsPatch(values)
  if (!sanitized.ok) throw new Error(`invalid settings: ${sanitized.errors.join('; ')}`)
  const stored = readOverlay(file)
  if (stored.future) {
    logger?.warn?.(
      'MAX settings file %s uses unsupported format version %s but this release supports %d; preserving the file and refusing to overwrite it',
      file,
      String(stored.version ?? 'unknown'),
      SETTINGS_SCHEMA_VERSION,
    )
    const error = new Error(
      `settings file format version ${String(stored.version ?? 'unknown')} is not supported by this release ` +
        `(max ${SETTINGS_SCHEMA_VERSION}); refusing to overwrite it`,
    )
    error.code = 'SETTINGS_FUTURE_VERSION'
    error.storedVersion = stored.version
    throw error
  }
  const document = {
    version: SETTINGS_SCHEMA_VERSION,
    values: sanitized.values,
    unknown: stored.unknown,
  }
  // Unrecognized top-level fields of a versioned file keep their original level.
  Object.assign(document, stored.extras)
  const directory = dirname(file)
  // Every missing ancestor and the overlay directory itself become 0700, even
  // when created by an older release with a broader mode.
  ensurePrivateDir(directory)
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writePrivateFile(tmp, `${JSON.stringify(document, null, 2)}\n`)
    renameSync(tmp, file)
    chmodSync(file, 0o600)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // the tmp file may not exist
    }
    throw error
  }
  return sanitized.values
}

/**
 * Return a new config with the valid allowlisted overrides applied. Unknown and
 * invalid override keys are ignored; the source config is never mutated.
 */
export function mergeSettings(config, overrides) {
  const base = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const { values } = sanitizeSettingsPatch(overrides)
  return { ...base, ...values }
}

function sendJson(res, status, payload) {
  if (!res || typeof res.end !== 'function') return
  try {
    res.statusCode = status
    if (typeof res.setHeader === 'function') {
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
    }
    res.end(JSON.stringify(payload))
  } catch {
    // the response may already be closed
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
      req.resume?.()
    }
    const declared = Number(req?.headers?.['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      const error = new Error(`settings body exceeds ${limit} bytes`)
      error.status = 413
      fail(error)
      return
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        const error = new Error(`settings body exceeds ${limit} bytes`)
        error.status = 413
        fail(error)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    req.on('aborted', () => {
      const error = new Error('request aborted')
      error.status = 400
      fail(error)
    })
  })
}

/**
 * JSON-only handler for the DSH client page. Authentication is expected to
 * happen before it is called: the host wraps it with
 * the webServer admission layer (`auth: 'required'`), so the handler itself
 * performs no token check.
 */
export function createSettingsApi({ file, getValues, getStatus, getVersion, logger, onSave } = {}) {
  const snapshot = async (getter) => (typeof getter === 'function' ? await getter() : undefined)
  return async function settingsApi(req, res) {
    const method = String(req?.method ?? '').toUpperCase()
    if (method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        values: (await snapshot(getValues)) ?? {},
        status: (await snapshot(getStatus)) ?? {},
        version: await snapshot(getVersion),
      })
      return
    }
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    let raw
    try {
      raw = await readBody(req, SETTINGS_BODY_LIMIT)
    } catch (error) {
      const tooLarge = error?.status === 413
      sendJson(res, tooLarge ? 413 : 400, {
        ok: false,
        error: tooLarge ? 'request body too large' : 'cannot read request body',
      })
      return
    }
    let patch
    try {
      patch = JSON.parse(raw)
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON' })
      return
    }
    const sanitized = sanitizeSettingsPatch(patch)
    if (!sanitized.ok) {
      sendJson(res, 400, {
        ok: false,
        error: sanitized.errors.join('; '),
        errors: sanitized.errors,
        ignored: sanitized.ignored,
      })
      return
    }
    try {
      const saved = saveSettings(file, mergeSettings(loadSettings(file), sanitized.values), { logger })
      const current = (await snapshot(getValues)) ?? {}
      let applied
      let restartRequired = true
      if (typeof onSave === 'function') {
        try {
          const outcome = await onSave(saved)
          applied = outcome?.applied
          restartRequired = outcome?.restartRequired === true
        } catch (error) {
          logger?.warn?.('cannot apply MAX settings live: %s', error?.message || String(error))
        }
      }
      const payload = { ok: true, values: { ...current, ...saved }, restartRequired }
      if (applied) payload.applied = applied
      if (sanitized.ignored.length > 0) payload.ignored = sanitized.ignored
      sendJson(res, 200, payload)
    } catch (error) {
      if (error?.code === 'SETTINGS_FUTURE_VERSION') {
        // Never downgrade/overwrite a file owned by a newer release. `saveSettings`
        // already warned through the logger; report a conflict to the client and
        // leave the file untouched.
        sendJson(res, 409, {
          ok: false,
          error: 'settings file was written by a newer version of the plugin; refusing to overwrite it',
          storedVersion: error.storedVersion,
          schemaVersion: SETTINGS_SCHEMA_VERSION,
        })
        return
      }
      logger?.warn?.('cannot save MAX settings: %s', error?.message || String(error))
      sendJson(res, 500, { ok: false, error: 'cannot save settings' })
    }
  }
}
