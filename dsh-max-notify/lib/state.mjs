/**
 * Durable, crash-safe plugin state.
 *
 * Stored outside the repository (default `$DSH_HOME/max-notify/state.json`) so a
 * public checkout never carries private ids. Schema v2 adds:
 *  - `health`       — last poll/send/error snapshot for `/health` and monitoring;
 *  - `processed`    — bounded dedupe keys of handled MAX updates (at-least-once polling);
 *  - `pendingCards` — approval/question cards that must be marked stale after a reload;
 *  - `approvalRules`— explicitly remembered tool approvals (`/approve`-style scope);
 *  - `schemaVersion`— migration marker (v1 state loads unchanged).
 *
 * Durability contract:
 *  - writes are atomic (unique 0600 tmp file in a 0700 directory → fsync →
 *    rename → directory fsync), so a crash can never leave truncated JSON;
 *  - a newer `schemaVersion` (written by a future release) is never interpreted
 *    or overwritten: it is backed up to `<file>.future-<ts>`, a warning is
 *    logged and persistence stays disabled until the operator upgrades. A
 *    `schemaVersion` that is present but not a positive integer ("v3", null…)
 *    is treated the same way — the file is preserved, never downgraded.
 *  - the durable webhook queue is capped by BOTH count and bytes on load and
 *    on every write (defaults 200 entries / 8 MiB, oldest updates dropped).
 */
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const STATE_SCHEMA_VERSION = 2
const PROCESSED_LIMIT = 1000
const PROCESSED_TTL_MS = 7 * 24 * 60 * 60 * 1000
// P1 webhook caps: one update body and the whole durable queue. Callers may
// override all three via pushWebhookQueue(entry, max, maxBytes, entryMaxBytes).
const WEBHOOK_QUEUE_MAX = 200
const WEBHOOK_ENTRY_BYTES_MAX = 64 * 1024
const WEBHOOK_QUEUE_BYTES_MAX = 8 * 1024 * 1024

function positiveInt(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.trunc(parsed)) : fallback
}

/**
 * Parse a stored schema marker; only a positive integer is a schema this release
 * can interpret. `undefined` means the marker is absent (legacy file). Any other
 * present value ("v3", null, 1.5, true…) is unparseable and must be treated like
 * a future schema — preserve the file, never overwrite it.
 */
function storedSchemaVersionOf(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * Best-effort fsync of a directory so the preceding rename is durable after a
 * crash. Opening a directory read-only works on POSIX; platforms that refuse it
 * are ignored — the data file itself has already been fsynced.
 */
function fsyncDirectory(directory) {
  let fd
  try {
    fd = openSync(directory, 'r')
    fsyncSync(fd)
  } catch {
    // directory fsync is not portable; the file fsync is the hard guarantee
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // already closed
      }
    }
  }
}

/**
 * Crash-safe atomic write with private permissions: unique tmp file next to the
 * target, fsync of the file, rename over the target, fsync of the directory.
 * Throws on failure so callers can log and keep running.
 */
function writeFileAtomic(path, contents) {
  const directory = dirname(path)
  // The state holds private chat ids: keep the directory 0700 even when an older
  // release or a permissive umask created it with broader bits.
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try {
    chmodSync(directory, 0o700)
  } catch {
    // best effort (some filesystems do not support chmod)
  }
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd
  try {
    fd = openSync(tmp, 'w', 0o600)
    chmodSync(tmp, 0o600)
    writeFileSync(fd, contents)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, path)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // already closed
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // the tmp file may not exist
    }
    throw error
  }
  fsyncDirectory(directory)
}

/** Resolve the state file: explicit config path, or `$DSH_HOME/max-notify/state.json`. */
export function resolveStateFile(config = {}) {
  if (typeof config.stateFile === 'string' && config.stateFile.trim() !== '') return config.stateFile
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'max-notify', 'state.json')
}

/**
 * Create the state store. Reads once at startup, writes atomically with a
 * short debounce (one write per burst of updates).
 */
export function createState({ file, logger, chatId } = {}) {
  const state = {
    schemaVersion: STATE_SCHEMA_VERSION,
    marker: undefined,
    sessions: {},
    mode: undefined,
    muteUntil: undefined,
    digestDate: undefined,
    health: {},
    /** @type {Array<{key: string, at: number}>} */
    processed: [],
    /** @type {Array<{token: string, kind: 'approval'|'question', messageId?: string, chatId?: string, createdAt: number}>} */
    pendingCards: [],
    /** @type {Array<{tool: string, until: number, createdAt: number}>} */
    approvalRules: [],
    /** scheduleId -> {mode: 'read-only'|'auto', title?: string, updatedAt: number} */
    schedulePolicies: {},
    /** periodKey:threshold -> timestamp of the last sent budget alert */
    budgetAlerts: {},
    /** Durable webhook updates: [{ key, update, at }] */
    webhookQueue: [],
    /** sessionId -> anchor message mid (first MAX reply of the session) */
    anchors: {},
    /** mid -> sessionId for every forwarded final message (reply routing) */
    messageSessions: {},
  }

  // Byte accounting for the durable webhook queue. Sizes are cached per entry
  // object so a push/shift is O(dropped entries), not O(queue * body size).
  const webhookEntrySizes = new WeakMap()
  let webhookQueueBytes = 0

  function measureWebhookEntry(entry) {
    if (!entry || typeof entry !== 'object') return 0
    try {
      return Buffer.byteLength(JSON.stringify(entry), 'utf8')
    } catch {
      return 0
    }
  }

  function sizeOfWebhookEntry(entry) {
    let size = webhookEntrySizes.get(entry)
    if (size === undefined) {
      size = measureWebhookEntry(entry)
      webhookEntrySizes.set(entry, size)
    }
    return size
  }

  function recalcWebhookQueueBytes() {
    webhookQueueBytes = 0
    for (const entry of state.webhookQueue) webhookQueueBytes += sizeOfWebhookEntry(entry)
    return webhookQueueBytes
  }

  /**
   * Enforce the BOTH caps on the in-memory queue: keep at most `limit` entries
   * and drop the oldest tail until the byte budget fits. Shared by load and
   * `setWebhookQueue` (push has its own incremental accounting). Returns the
   * number of dropped entries.
   */
  function trimWebhookQueue(limit = WEBHOOK_QUEUE_MAX, maxBytes = WEBHOOK_QUEUE_BYTES_MAX) {
    const countLimit = Math.max(1, Number(limit) || WEBHOOK_QUEUE_MAX)
    const byteLimit = positiveInt(maxBytes, WEBHOOK_QUEUE_BYTES_MAX)
    let dropped = 0
    if (state.webhookQueue.length > countLimit) {
      dropped += state.webhookQueue.length - countLimit
      state.webhookQueue.splice(0, state.webhookQueue.length - countLimit)
    }
    recalcWebhookQueueBytes()
    while (state.webhookQueue.length > 0 && webhookQueueBytes > byteLimit) {
      const removed = state.webhookQueue.shift()
      webhookQueueBytes -= sizeOfWebhookEntry(removed)
      dropped += 1
    }
    return dropped
  }

  function validWebhookEntry(entry) {
    return Boolean(entry) && typeof entry === 'object' && entry.update && typeof entry.update === 'object'
  }

  /**
   * Result of pushWebhookQueue. It is a Number (depth) for backwards
   * compatibility with existing callers, with extra metrics attached:
   * `.depth`, `.bytes`, `.added`, `.dropped`, `.rejected`, `.reason`.
   * `toJSON()` keeps health/state serialization as a plain number.
   */
  function webhookQueueResult(extra = {}) {
    const depth = state.webhookQueue.length
    const result = new Number(depth)
    result.depth = depth
    result.bytes = webhookQueueBytes
    result.added = false
    result.dropped = 0
    result.rejected = false
    Object.assign(result, extra)
    result.toJSON = () => depth
    return result
  }

  let storedSchemaVersion
  let persistenceBlocked = false
  let blockedSaveWarned = false
  let loaded

  try {
    loaded = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error instanceof SyntaxError) {
      // Corrupt JSON only: keep the broken file for post-mortem, then start fresh.
      logger?.warn?.('MAX state file %s is corrupt; starting fresh (%s)', file, error?.message || String(error))
      try {
        renameSync(file, `${file}.corrupt-${Date.now()}`)
      } catch {
        // keep the original if it cannot be moved
      }
    } else if (error?.code !== 'ENOENT') {
      // A permission/IO error is not corruption: never rename a file that could
      // not be read — it may still be valid.
      logger?.warn?.('cannot read MAX state file %s: %s', file, error?.message || String(error))
    }
  }

  /** Copy a state file this release refuses to own, keeping 0600 on the backup. */
  function backUpStateFile(label) {
    try {
      const backup = `${file}.future-${Date.now()}`
      copyFileSync(file, backup)
      try {
        chmodSync(backup, 0o600)
      } catch {
        // best effort
      }
    } catch (error) {
      logger?.warn?.(`cannot back up ${label} MAX state file %s: %s`, file, error?.message || String(error))
    }
  }

  if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
    const hasSchemaMarker = Object.hasOwn(loaded, 'schemaVersion') && loaded.schemaVersion !== undefined
    const parsedVersion = hasSchemaMarker ? storedSchemaVersionOf(loaded.schemaVersion) : undefined
    storedSchemaVersion = parsedVersion
    if (hasSchemaMarker && parsedVersion === undefined) {
      // A marker is present but is not a positive integer ("v3", null, 1.5…).
      // This release cannot know what the file means, so treat it exactly like a
      // future schema: preserve byte-for-byte, start empty, disable persistence.
      persistenceBlocked = true
      // Expose the raw marker for diagnostics instead of pretending it was absent.
      storedSchemaVersion = loaded.schemaVersion
      logger?.warn?.(
        'MAX state file %s has an invalid schemaVersion %s (expected a positive integer); preserving the file, starting empty and disabling persistence until the file is fixed or the plugin is upgraded',
        file,
        String(loaded.schemaVersion),
      )
      backUpStateFile('unparseable')
    } else if (parsedVersion !== undefined && parsedVersion > STATE_SCHEMA_VERSION) {
      // A future release owns this file: preserve it byte-for-byte and disable
      // persistence instead of silently downgrading/overwriting unknown fields.
      persistenceBlocked = true
      logger?.warn?.(
        'MAX state file %s uses schemaVersion %d but this plugin supports %d; preserving the file, starting empty and disabling persistence until the plugin is upgraded',
        file,
        parsedVersion,
        STATE_SCHEMA_VERSION,
      )
      backUpStateFile('newer')
    }
  }

  try {
    if (!persistenceBlocked && loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
      const parsed = loaded
      if (parsed.marker !== undefined) state.marker = parsed.marker
      if (parsed.mode === 'all' || parsed.mode === 'errors' || parsed.mode === 'mute') state.mode = parsed.mode
      if (typeof parsed.muteUntil === 'number') state.muteUntil = parsed.muteUntil
      if (typeof parsed.digestDate === 'string') state.digestDate = parsed.digestDate
      if (parsed.health && typeof parsed.health === 'object') state.health = parsed.health
      if (Array.isArray(parsed.processed)) {
        state.processed = parsed.processed.filter((entry) => entry && typeof entry.key === 'string' && Number.isFinite(entry.at))
      }
      if (Array.isArray(parsed.pendingCards)) {
        state.pendingCards = parsed.pendingCards.filter(
          (entry) => entry && typeof entry.token === 'string' && (entry.kind === 'approval' || entry.kind === 'question'),
        )
      }
      if (parsed.anchors && typeof parsed.anchors === 'object' && !Array.isArray(parsed.anchors)) {
        state.anchors = { ...parsed.anchors }
      }
      if (parsed.messageSessions && typeof parsed.messageSessions === 'object' && !Array.isArray(parsed.messageSessions)) {
        state.messageSessions = { ...parsed.messageSessions }
      }
      if (Array.isArray(parsed.webhookQueue)) {
        // Apply BOTH caps on load, not only on push: a state file written by an
        // older release (or edited by hand) must not start with an oversized
        // queue. Keep the 200 / 8 MiB defaults and drop the oldest updates.
        state.webhookQueue = parsed.webhookQueue.filter(validWebhookEntry)
        const dropped = trimWebhookQueue(WEBHOOK_QUEUE_MAX, WEBHOOK_QUEUE_BYTES_MAX)
        if (dropped > 0) {
          logger?.warn?.(
            'MAX state file %s webhookQueue exceeded its caps on load; dropped %d oldest update(s) (kept %d entries / %d bytes)',
            file,
            dropped,
            state.webhookQueue.length,
            webhookQueueBytes,
          )
        }
      }
      if (parsed.budgetAlerts && typeof parsed.budgetAlerts === 'object' && !Array.isArray(parsed.budgetAlerts)) {
        state.budgetAlerts = { ...parsed.budgetAlerts }
      }
      if (parsed.schedulePolicies && typeof parsed.schedulePolicies === 'object' && !Array.isArray(parsed.schedulePolicies)) {
        state.schedulePolicies = {}
        for (const [id, policy] of Object.entries(parsed.schedulePolicies)) {
          if (!policy || typeof policy !== 'object') continue
          const mode = policy.mode === 'read-only' || policy.mode === 'auto' ? policy.mode : undefined
          if (!mode) continue
          state.schedulePolicies[String(id)] = {
            mode,
            title: typeof policy.title === 'string' ? policy.title.slice(0, 120) : '',
            updatedAt: Number.isFinite(Number(policy.updatedAt)) ? Number(policy.updatedAt) : Date.now(),
          }
        }
      }
      if (Array.isArray(parsed.approvalRules)) {
        state.approvalRules = parsed.approvalRules.filter(
          (rule) => rule && typeof rule.tool === 'string' && Number.isFinite(rule.until),
        )
      }
      if (parsed.sessions && typeof parsed.sessions === 'object') {
        // Keep only the configured chat's session: a shared state file may hold
        // leftovers from tests or other targets.
        if (chatId !== undefined && chatId !== null) {
          const value = parsed.sessions[String(chatId)]
          if (typeof value === 'string' && value !== '') state.sessions = { [String(chatId)]: value }
        } else {
          state.sessions = parsed.sessions
        }
      }
    }
  } catch (error) {
    logger?.warn?.('cannot load MAX state file %s; keeping defaults (%s)', file, error?.message || String(error))
  }

  // Drop expired dedupe keys and approval rules immediately on load.
  prune()

  let timer
  let disposed = false

  function prune() {
    const now = Date.now()
    for (let index = state.processed.length - 1; index >= 0; index -= 1) {
      if (state.processed[index].at < now - PROCESSED_TTL_MS) state.processed.splice(index, 1)
    }
    if (state.processed.length > PROCESSED_LIMIT) state.processed.splice(0, state.processed.length - PROCESSED_LIMIT)
    state.approvalRules = state.approvalRules.filter((rule) => rule.until > now)
    if (state.pendingCards.length > 50) state.pendingCards.splice(0, state.pendingCards.length - 50)
  }

  function save() {
    if (persistenceBlocked) {
      if (!blockedSaveWarned) {
        blockedSaveWarned = true
        logger?.warn?.(
          'refusing to overwrite MAX state file %s written by a newer schema or with an unparseable schema marker (stored %s, supported %d); persistence stays disabled',
          file,
          storedSchemaVersion,
          STATE_SCHEMA_VERSION,
        )
      }
      return false
    }
    try {
      prune()
      writeFileAtomic(
        file,
        `${JSON.stringify(
          {
            schemaVersion: STATE_SCHEMA_VERSION,
            marker: state.marker,
            sessions: state.sessions,
            mode: state.mode,
            muteUntil: state.muteUntil,
            digestDate: state.digestDate,
            health: state.health,
            processed: state.processed,
            pendingCards: state.pendingCards,
            approvalRules: state.approvalRules,
            schedulePolicies: state.schedulePolicies,
            budgetAlerts: state.budgetAlerts,
            webhookQueue: state.webhookQueue,
            anchors: state.anchors,
            messageSessions: state.messageSessions,
          },
          null,
          2,
        )}\n`,
      )
      return true
    } catch (error) {
      logger?.warn?.('cannot persist MAX state to %s: %s', file, error?.message || String(error))
      return false
    }
  }

  function saveSoon() {
    if (disposed || timer) return
    timer = setTimeout(() => {
      timer = undefined
      save()
    }, 250)
    timer.unref?.()
  }

  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    /**
     * Schema marker found on disk. Absent marker → `undefined` (legacy file);
     * a positive integer when valid; the raw stored value when it is present but
     * unparseable (in that case `persistenceBlocked` is true).
     */
    get storedSchemaVersion() {
      return storedSchemaVersion
    },
    /** True when the file is newer/unparseable and must not be written. */
    get persistenceBlocked() {
      return persistenceBlocked
    },
    get marker() {
      return state.marker
    },
    setMarker(marker) {
      if (marker === undefined || marker === null) return
      state.marker = marker
      saveSoon()
    },
    sessionFor(chatId) {
      const value = state.sessions[String(chatId)]
      return typeof value === 'string' && value !== '' ? value : undefined
    },
    setSession(chatId, sessionId) {
      if (sessionId === undefined || sessionId === null) return
      state.sessions[String(chatId)] = String(sessionId)
      saveSoon()
    },
    forgetSession(chatId) {
      delete state.sessions[String(chatId)]
      saveSoon()
    },
    getMode() {
      return state.mode
    },
    setMode(mode) {
      state.mode = mode
      saveSoon()
    },
    getMuteUntil() {
      return state.muteUntil
    },
    setMuteUntil(value) {
      state.muteUntil = value
      saveSoon()
    },
    getDigestDate() {
      return state.digestDate
    },
    setDigestDate(value) {
      state.digestDate = value
      saveSoon()
    },
    getHealth() {
      return { ...state.health }
    },
    setHealth(patch) {
      if (!patch || typeof patch !== 'object') return
      state.health = { ...state.health, ...patch }
      saveSoon()
    },
    hasProcessed(key) {
      const value = String(key)
      return state.processed.some((entry) => entry.key === value)
    },
    markProcessed(key) {
      const value = String(key)
      if (value === '' || state.processed.some((entry) => entry.key === value)) return
      state.processed.push({ key: value, at: Date.now() })
      saveSoon()
    },
    listPendingCards() {
      return state.pendingCards.map((entry) => ({ ...entry }))
    },
    addPendingCard(card) {
      if (!card || typeof card.token !== 'string') return
      state.pendingCards.push({ ...card, createdAt: card.createdAt ?? Date.now() })
      saveSoon()
    },
    removePendingCard(token) {
      const index = state.pendingCards.findIndex((entry) => entry.token === token)
      if (index >= 0) {
        state.pendingCards.splice(index, 1)
        saveSoon()
      }
    },
    getSchedulePolicy(id) {
      const policy = state.schedulePolicies[String(id ?? '')]
      return policy ? { ...policy } : undefined
    },
    listSchedulePolicies() {
      return Object.fromEntries(Object.entries(state.schedulePolicies).map(([id, policy]) => [id, { ...policy }]))
    },
    setSchedulePolicy(id, policy) {
      const key = String(id ?? '')
      if (key === '') return false
      const mode = policy?.mode
      if (mode !== 'read-only' && mode !== 'auto') return false
      state.schedulePolicies[key] = {
        mode,
        title: typeof policy.title === 'string' ? policy.title.slice(0, 120) : '',
        updatedAt: Date.now(),
      }
      saveSoon()
      return true
    },
    removeSchedulePolicy(id) {
      const key = String(id ?? '')
      if (state.schedulePolicies[key] === undefined) return false
      delete state.schedulePolicies[key]
      saveSoon()
      return true
    },
    approvalRuleFor(toolName, at = Date.now()) {
      const name = String(toolName ?? '')
      return state.approvalRules.find((rule) => rule.tool === name && rule.until > at)
    },
    setApprovalRule(toolName, until) {
      const name = String(toolName ?? '')
      if (name === '' || !Number.isFinite(until)) return
      state.approvalRules = state.approvalRules.filter((rule) => rule.tool !== name && rule.until > Date.now())
      state.approvalRules.push({ tool: name, until, createdAt: Date.now() })
      saveSoon()
    },
    /** First MAX message of a session (thread anchor). */
    getAnchor(sessionId) {
      const value = state.anchors[String(sessionId ?? '')]
      return typeof value === 'string' && value !== '' ? value : undefined
    },
    /** Remember the anchor and map the message id back to the session. */
    setAnchor(sessionId, mid) {
      const sid = String(sessionId ?? '')
      const messageId = String(mid ?? '')
      if (sid === '' || messageId === '') return
      state.anchors[sid] = messageId
      this.mapMessage(sid, messageId)
    },
    /** Map one forwarded message to its session so a MAX reply can route back. */
    mapMessage(sessionId, mid) {
      const sid = String(sessionId ?? '')
      const messageId = String(mid ?? '')
      if (sid === '' || messageId === '') return
      state.messageSessions[messageId] = sid
      const keys = Object.keys(state.messageSessions)
      if (keys.length > 1000) {
        for (const key of keys.slice(0, keys.length - 1000)) delete state.messageSessions[key]
      }
      saveSoon()
    },
    findSessionByMid(mid) {
      const messageId = String(mid ?? '')
      if (messageId === '') return undefined
      const value = state.messageSessions[messageId]
      return typeof value === 'string' && value !== '' ? value : undefined
    },
    clearAnchor(sessionId) {
      delete state.anchors[String(sessionId ?? '')]
      saveSoon()
    },
    getWebhookQueue() {
      return state.webhookQueue.map((entry) => ({ ...entry }))
    },
    /**
     * Replace the durable queue. The same BOTH caps as `pushWebhookQueue`
     * apply (count and total bytes, oldest first), so a caller cannot bypass
     * them by installing a whole list. Defaults are 200 entries / 8 MiB; the
     * optional arguments exist for mirrored configuration in tests/callers.
     */
    setWebhookQueue(queue, max = WEBHOOK_QUEUE_MAX, maxBytes = WEBHOOK_QUEUE_BYTES_MAX) {
      state.webhookQueue = Array.isArray(queue) ? queue.filter(validWebhookEntry) : []
      trimWebhookQueue(max, maxBytes)
      saveSoon()
    },
    /**
     * Persist one update under BOTH a count cap and a byte cap. Oversized
     * entries are rejected outright; otherwise the oldest entries are dropped
     * until the queue fits both caps. Returns a depth Number with `.bytes`
     * (and `.added`/`.dropped`/`.rejected`/`.reason`) attached.
     *
     * Only `entry` is required: two-argument callers keep working unchanged.
     */
    pushWebhookQueue(
      entry,
      max = WEBHOOK_QUEUE_MAX,
      maxBytes = WEBHOOK_QUEUE_BYTES_MAX,
      entryMaxBytes = WEBHOOK_ENTRY_BYTES_MAX,
    ) {
      if (!validWebhookEntry(entry)) return webhookQueueResult()
      const limit = Math.max(1, Number(max) || WEBHOOK_QUEUE_MAX)
      const byteLimit = positiveInt(maxBytes, WEBHOOK_QUEUE_BYTES_MAX)
      const entryLimit = positiveInt(entryMaxBytes, WEBHOOK_ENTRY_BYTES_MAX)
      const size = measureWebhookEntry(entry)

      if (size > entryLimit) return webhookQueueResult({ rejected: true, reason: 'entry-bytes' })
      // Even an empty queue cannot hold it: never drop the whole history just
      // to immediately discard the newcomer as well.
      if (size > byteLimit) return webhookQueueResult({ rejected: true, reason: 'queue-bytes' })

      state.webhookQueue.push(entry)
      webhookEntrySizes.set(entry, size)
      webhookQueueBytes += size
      let dropped = 0
      while ((state.webhookQueue.length > limit || webhookQueueBytes > byteLimit) && state.webhookQueue.length > 0) {
        const removed = state.webhookQueue.shift()
        webhookQueueBytes -= sizeOfWebhookEntry(removed)
        dropped += 1
      }
      saveSoon()
      return webhookQueueResult({ added: true, dropped })
    },
    shiftWebhookQueue() {
      const removed = state.webhookQueue.shift()
      if (removed !== undefined) webhookQueueBytes -= sizeOfWebhookEntry(removed)
      saveSoon()
      return state.webhookQueue.length
    },
    /**
     * Atomically remove and return the current head of the durable queue.
     *
     * This is the drain primitive: the caller gets exactly the entry it is
     * about to process, already detached from the queue. Concurrent pushes —
     * including overflow evictions that run while the caller awaits — can
     * therefore never change *which* entry gets removed later. Byte counters
     * follow the removed entry and the change is scheduled for a save.
     * Returns `undefined` when the queue is empty.
     *
     * The returned value is the queue's own entry object (so `key`, `update`
     * and a previously bumped `attempts` are visible); a failed processing
     * attempt must hand the same object back through `returnWebhookHead()`.
     */
    takeWebhookHead() {
      if (state.webhookQueue.length === 0) return undefined
      const head = state.webhookQueue.shift()
      webhookQueueBytes -= sizeOfWebhookEntry(head)
      // Defensive: a corrupted byte counter must never go negative and poison
      // later cap decisions.
      if (webhookQueueBytes < 0) webhookQueueBytes = 0
      saveSoon()
      return head
    },
    /**
     * Failure path: put a previously taken entry back at the FRONT of the
     * queue. Exactly one entry is inserted and no other entry is removed, so a
     * poison update can never silently displace a newer accepted update.
     * `immediate: true` writes synchronously (attempt counting must survive a
     * crash); the default debounces like every other mutation.
     *
     * A duplicate call for an entry that is already queued is a no-op, so a
     * retry can never duplicate an update. Returns the resulting queue depth.
     */
    returnWebhookHead(entry, { immediate = false } = {}) {
      if (!validWebhookEntry(entry)) return state.webhookQueue.length
      if (state.webhookQueue.includes(entry)) return state.webhookQueue.length
      state.webhookQueue.unshift(entry)
      const size = measureWebhookEntry(entry)
      webhookEntrySizes.set(entry, size)
      webhookQueueBytes += size
      if (immediate) save()
      else saveSoon()
      return state.webhookQueue.length
    },
    /**
     * Bump the head's attempt counter. Writes immediately by default: this is
     * the dead-letter accuracy path (index.js drops after 3 attempts), so a
     * 250 ms debounce could lose the count on a crash. Pass
     * `{ immediate: false }` only for non-critical bookkeeping.
     */
    bumpWebhookHeadAttempts({ immediate = true } = {}) {
      const head = state.webhookQueue[0]
      if (!head) return 0
      head.attempts = (Number(head.attempts) || 0) + 1
      const previous = webhookEntrySizes.get(head) ?? measureWebhookEntry(head)
      const updated = measureWebhookEntry(head)
      webhookEntrySizes.set(head, updated)
      webhookQueueBytes += updated - previous
      if (immediate) save()
      else saveSoon()
      return head.attempts
    },
    /** Byte/depth metrics for the durable webhook queue. */
    getWebhookQueueStats() {
      return { depth: state.webhookQueue.length, bytes: webhookQueueBytes }
    },
    getWebhookQueueBytes() {
      return webhookQueueBytes
    },
    snapshot() {
      return {
        depth: state.webhookQueue.length,
        bytes: webhookQueueBytes,
        webhookQueueDepth: state.webhookQueue.length,
        webhookQueueBytes,
      }
    },
    getBudgetAlerts() {
      return { ...state.budgetAlerts }
    },
    setBudgetAlerts(alerts) {
      if (!alerts || typeof alerts !== 'object') return
      state.budgetAlerts = { ...alerts }
      saveSoon()
    },
    clearApprovalRules() {
      state.approvalRules = []
      saveSoon()
    },
    save,
    dispose() {
      disposed = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      save()
    },
  }
}
