/**
 * Global outbound scheduler for MAX API requests.
 *
 * MAX allows ~2 messages/second per chat and ~30 requests/second overall. Every
 * request goes through two token buckets; approvals/questions/errors use a
 * higher priority lane so they are not delayed behind notification bursts.
 *
 * The scheduler is transport-agnostic: `acquire(chatKey, priority)` resolves
 * when the caller may issue the request. A missing/`null` chat key means the
 * request is only counted against the global bucket (e.g. media uploads or
 * message edits where the chat is not known at the call site).
 *
 * Queue cap: at most `maxQueue` (default 1000) requests may wait for a token. A
 * request that cannot be admitted immediately and finds the queue at its cap is
 * rejected with an `Error` whose `code` is `MAX_LIMITER_QUEUE_FULL` (and
 * `error.retryable === true`) instead of growing the queue without bound. This
 * is a transient overload signal, not a permanent failure: the outbox delivery
 * loop catches any send error and retries the item with exponential backoff (see
 * `runItem()` in `lib/outbox.mjs`), so callers must treat this code as a
 * retryable failure and must not drop the message.
 *
 * Selection: the pump picks one eligible waiter per step with a single linear
 * scan (critical priority lane first, then FIFO by `enqueuedAt`). The queue is
 * never sorted on each pick, so a selection is O(n) in the queue depth instead
 * of O(n log n) per pick.
 *
 * Timers: while the queue is non-empty the refill timer is deliberately kept
 * referenced. An unref'd timer would let Node exit with `acquire()` promises
 * still pending (unsettled top-level await), so a pending outbound request could
 * silently never resolve. The timer is cleared as soon as the queue drains, and
 * `stop()` rejects every waiter and clears the timer.
 *
 * Chat buckets: bounded by `maxChatBuckets` (default 500) with least-recently-
 * used eviction. Eviction only picks a bucket that has no queued waiter; a chat
 * that is actively sending is therefore never dropped. The token state of every
 * evicted bucket is kept in a separate bounded LRU map and restored when the
 * chat is seen again, so an eviction never resets a chat's per-chat rate window
 * (a re-created bucket inherits the previous send time/tokens). The bound is
 * therefore soft: if every bucket belongs to a chat with queued waiters, a new
 * bucket may push the map above `maxChatBuckets` (at most by the number of
 * distinct waiting chats, which the hard `maxQueue` cap bounds). `waitFor()`
 * never creates, refills or reorders buckets; it is a pure estimate.
 */
export const PRIORITY = Object.freeze({ normal: 0, critical: 10 })
export const DEFAULT_MAX_CHAT_BUCKETS = 500
export const DEFAULT_MAX_QUEUE = 1000

/** `error.code` of the rejection returned when the wait queue is at its cap. */
export const QUEUE_FULL_CODE = 'MAX_LIMITER_QUEUE_FULL'

/** Parse a positive integer option, falling back to `fallback` when invalid. */
function positiveInteger(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback
}

/** Parse a non-negative integer option, falling back to `fallback` when invalid. */
function nonNegativeInteger(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback
}

export function createLimiter({
  perChatPerSecond = 2,
  globalPerSecond = 30,
  maxChatBuckets = DEFAULT_MAX_CHAT_BUCKETS,
  maxQueue = DEFAULT_MAX_QUEUE,
  now = () => Date.now(),
  logger,
} = {}) {
  const chatCapacity = Math.max(1, perChatPerSecond)
  const globalCapacity = Math.max(1, globalPerSecond)
  const bucketLimit = positiveInteger(maxChatBuckets, DEFAULT_MAX_CHAT_BUCKETS)
  const queueLimit = nonNegativeInteger(maxQueue, DEFAULT_MAX_QUEUE)
  /** Map iteration order is the LRU order: first entry = least recently used. */
  const chatBuckets = new Map()
  /**
   * Token state of recently evicted buckets, keyed by chat, in LRU order.
   * Restoring it on the next `acquire()` keeps a chat's rate window intact even
   * when its bucket was dropped to obey `maxChatBuckets`.
   */
  const retiredBuckets = new Map()
  /** Chat key -> number of waiters for that chat; such buckets are never evicted. */
  const pendingByChat = new Map()
  const globalBucket = { tokens: globalCapacity, last: now() }
  /** @type {Array<{chatKey: string|null, priority: number, enqueuedAt: number, resolve: Function, reject: Function}>} */
  const queue = []
  let timer
  let draining = false
  let stopped = false
  const stats = {
    acquired: 0,
    queued: 0,
    waits: 0,
    totalWaitMs: 0,
    maxQueueDepth: 0,
    queueFull: 0,
    rejected: 0,
  }

  function touchBucket(chatKey, bucket) {
    // Re-insert to move the entry to the most-recently-used end of the Map.
    chatBuckets.delete(chatKey)
    chatBuckets.set(chatKey, bucket)
  }

  function retireBucket(chatKey, bucket) {
    retiredBuckets.delete(chatKey)
    retiredBuckets.set(chatKey, bucket)
    while (retiredBuckets.size > bucketLimit) {
      const oldest = retiredBuckets.keys().next().value
      if (oldest === undefined) break
      retiredBuckets.delete(oldest)
    }
  }

  /**
   * Evict the least recently used bucket that has no queued waiter.
   * @returns {boolean} false when every bucket is actively queued (soft overflow).
   */
  function evictOldestIdleBucket() {
    for (const chatKey of chatBuckets.keys()) {
      if (pendingByChat.has(chatKey)) continue
      const bucket = chatBuckets.get(chatKey)
      chatBuckets.delete(chatKey)
      retireBucket(chatKey, bucket)
      return true
    }
    return false
  }

  function bucketFor(chatKey) {
    const existing = chatBuckets.get(chatKey)
    if (existing) {
      touchBucket(chatKey, existing)
      return existing
    }
    let bucket = retiredBuckets.get(chatKey)
    if (bucket) {
      // Restored state keeps the last send time, so the refill is continuous.
      retiredBuckets.delete(chatKey)
      refill(bucket, chatCapacity, chatCapacity, now())
    } else {
      bucket = { tokens: chatCapacity, last: now() }
    }
    // Make room only among buckets that already exist, and never evict the
    // bucket currently being created. A chat with queued waiters is skipped, so
    // eviction can never reset an active chat's 2/s limit.
    while (chatBuckets.size >= bucketLimit) {
      if (!evictOldestIdleBucket()) break
    }
    chatBuckets.set(chatKey, bucket)
    return bucket
  }

  function noteQueued(chatKey) {
    if (chatKey === null || chatKey === undefined) return
    pendingByChat.set(chatKey, (pendingByChat.get(chatKey) || 0) + 1)
  }

  function noteSettled(chatKey) {
    if (chatKey === null || chatKey === undefined) return
    const count = pendingByChat.get(chatKey)
    if (!count) return
    if (count <= 1) pendingByChat.delete(chatKey)
    else pendingByChat.set(chatKey, count - 1)
  }

  function refill(bucket, rate, capacity, at) {
    const elapsedMs = at - bucket.last
    if (elapsedMs <= 0) return
    bucket.tokens = Math.min(capacity, bucket.tokens + (elapsedMs / 1000) * rate)
    bucket.last = at
  }

  /** Token count at `at` without mutating the bucket (used by read-only waitFor). */
  function projectedTokens(bucket, capacity, at) {
    const elapsedMs = Math.max(0, at - bucket.last)
    if (elapsedMs === 0) return bucket.tokens
    return Math.min(capacity, bucket.tokens + (elapsedMs / 1000) * capacity)
  }

  function available(chatKey, at) {
    refill(globalBucket, globalCapacity, globalCapacity, at)
    if (globalBucket.tokens < 1) return false
    if (chatKey === null || chatKey === undefined) return true
    const bucket = bucketFor(chatKey)
    refill(bucket, chatCapacity, chatCapacity, at)
    return bucket.tokens >= 1
  }

  function consume(chatKey, at) {
    refill(globalBucket, globalCapacity, globalCapacity, at)
    globalBucket.tokens -= 1
    if (chatKey !== null && chatKey !== undefined) {
      const bucket = bucketFor(chatKey)
      refill(bucket, chatCapacity, chatCapacity, at)
      bucket.tokens -= 1
    }
  }

  /**
   * Milliseconds until both buckets would allow one request for this key.
   * Read-only: it never creates, refills or reorders buckets, so callers
   * (metrics, tests) may probe freely without affecting scheduling.
   */
  function waitFor(chatKey, at = now()) {
    let waitMs = 0
    const globalTokens = projectedTokens(globalBucket, globalCapacity, at)
    if (globalTokens < 1) {
      waitMs = Math.max(waitMs, ((1 - globalTokens) / globalCapacity) * 1000)
    }
    if (chatKey !== null && chatKey !== undefined) {
      // A missing bucket means a fresh one would be created full of tokens; an
      // evicted bucket is estimated from its retired state without restoring it.
      const key = String(chatKey)
      const bucket = chatBuckets.get(key) ?? retiredBuckets.get(key)
      const tokens = bucket ? projectedTokens(bucket, chatCapacity, at) : chatCapacity
      if (tokens < 1) {
        waitMs = Math.max(waitMs, ((1 - tokens) / chatCapacity) * 1000)
      }
    }
    return Math.max(0, Math.ceil(waitMs))
  }

  /**
   * Pick one eligible waiter with a single linear scan: highest priority first,
   * then the earliest `enqueuedAt` (FIFO within a priority lane). Returns the
   * queue index or -1 when nothing can be admitted right now.
   */
  function pickEligible(at) {
    let picked = -1
    for (let index = 0; index < queue.length; index += 1) {
      const item = queue[index]
      if (picked !== -1) {
        const best = queue[picked]
        // Same ordering as the previous sort comparator, without sorting.
        if (item.priority < best.priority) continue
        if (item.priority === best.priority && item.enqueuedAt >= best.enqueuedAt) continue
      }
      if (available(item.chatKey, at)) picked = index
    }
    return picked
  }

  function pump() {
    if (draining || stopped) return
    draining = true
    try {
      while (queue.length > 0) {
        const at = now()
        const picked = pickEligible(at)
        if (picked === -1) break
        const [item] = queue.splice(picked, 1)
        noteSettled(item.chatKey)
        const waitMs = Math.max(0, at - item.enqueuedAt)
        stats.acquired += 1
        stats.totalWaitMs += waitMs
        consume(item.chatKey, at)
        item.resolve()
      }
      if (queue.length === 0) {
        // Nothing left to wait for: drop a previously scheduled refill timer so
        // an idle limiter does not keep the event loop alive.
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        return
      }
      if (!timer && !stopped) {
        const at = now()
        let waitMs = 1000
        for (const item of queue) waitMs = Math.min(waitMs, waitFor(item.chatKey, at))
        timer = setTimeout(() => {
          timer = undefined
          pump()
        }, Math.max(5, waitMs))
        // Kept referenced on purpose: an unref'd timer lets Node exit with
        // queued `acquire()` promises still unresolved.
      }
    } finally {
      draining = false
    }
  }

  /**
   * Wait until one request may be issued.
   * @param {string|null} [chatKey]
   * @param {number} [priority] - `PRIORITY.critical` jumps the queue.
   * @returns {Promise<void>} Rejects with `code = MAX_LIMITER_QUEUE_FULL` when
   *   the wait queue is full (retryable overload) or with a disposed error after
   *   `stop()`.
   */
  function acquire(chatKey = null, priority = PRIORITY.normal) {
    if (stopped) return Promise.reject(new Error('MAX limiter is disposed'))
    const key = chatKey === undefined || chatKey === null ? null : String(chatKey)
    const at = now()
    if (available(key, at)) {
      stats.acquired += 1
      consume(key, at)
      return Promise.resolve()
    }
    if (queue.length >= queueLimit) {
      // Hard cap: refuse instead of growing the queue without bound. The outbox
      // retries the item with backoff, so this is a retryable failure.
      stats.queueFull += 1
      const error = new Error(
        `MAX limiter queue is full (${queue.length}/${queueLimit} pending); retry after backoff`,
      )
      error.code = QUEUE_FULL_CODE
      error.retryable = true
      error.queueDepth = queue.length
      error.maxQueue = queueLimit
      return Promise.reject(error)
    }
    stats.queued += 1
    stats.waits += 1
    stats.maxQueueDepth = Math.max(stats.maxQueueDepth, queue.length + 1)
    return new Promise((resolve, reject) => {
      queue.push({
        chatKey: key,
        priority: Number(priority) || 0,
        enqueuedAt: now(),
        resolve: () => resolve(),
        reject,
      })
      noteQueued(key)
      pump()
    })
  }

  function stop() {
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
    while (queue.length > 0) {
      const item = queue.shift()
      noteSettled(item.chatKey)
      stats.rejected += 1
      item.reject?.(new Error('MAX limiter is disposed'))
    }
    pendingByChat.clear()
  }

  function snapshot() {
    return {
      ...stats,
      queueDepth: queue.length,
      maxQueue: queueLimit,
      chatBuckets: chatBuckets.size,
      retiredChatBuckets: retiredBuckets.size,
      maxChatBuckets: bucketLimit,
      perChatPerSecond: chatCapacity,
      globalPerSecond: globalCapacity,
      timerActive: timer !== undefined,
      stopped,
    }
  }

  return { acquire, stop, snapshot, pump, waitFor }
}
