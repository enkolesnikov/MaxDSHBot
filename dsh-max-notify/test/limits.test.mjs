import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { PRIORITY, createLimiter } from '../lib/limits.mjs'

const silent = { warn() {}, debug() {}, info() {} }
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

function makeLimiter(overrides = {}) {
  let time = 1_000_000
  const now = () => time
  const limiter = createLimiter({
    perChatPerSecond: 2,
    globalPerSecond: 100,
    now,
    logger: silent,
    ...overrides,
  })
  return {
    limiter,
    advance(ms) {
      time += ms
    },
    pump: () => limiter.pump()._pump?.(),
  }
}

test('two requests per chat pass immediately, the third waits for a refill', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 100, now: () => time, logger: silent })

  await limiter.acquire('chat-1')
  await limiter.acquire('chat-1')
  let thirdResolved = false
  const third = limiter.acquire('chat-1').then(() => {
    thirdResolved = true
  })
  await tick()
  assert.equal(thirdResolved, false)
  assert.equal(limiter.snapshot().queueDepth, 1)

  time += 500
  limiter.pump()
  await third
  assert.equal(limiter.snapshot().waits, 1)
  assert.ok(limiter.snapshot().totalWaitMs >= 0)
})

test('different chats use independent buckets', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 100, now: () => time, logger: silent })
  await limiter.acquire('chat-a')
  await limiter.acquire('chat-a')
  await limiter.acquire('chat-b')
  await limiter.acquire('chat-b')
  assert.equal(limiter.snapshot().queueDepth, 0)
})

test('global bucket limits all chats together', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 100, globalPerSecond: 2, now: () => time, logger: silent })
  await limiter.acquire('a')
  await limiter.acquire('b')
  let resolved = false
  const third = limiter.acquire('c').then(() => {
    resolved = true
  })
  await tick()
  assert.equal(resolved, false)
  time += 500
  limiter.pump()
  await third
})

test('critical requests jump the queue', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 2, now: () => time, logger: silent })
  await limiter.acquire('a')
  await limiter.acquire('a')
  const order = []
  const normal1 = limiter.acquire('a').then(() => order.push('normal1'))
  const normal2 = limiter.acquire('a').then(() => order.push('normal2'))
  const critical = limiter.acquire('a', PRIORITY.critical).then(() => order.push('critical'))
  time += 500
  limiter.pump()
  await critical
  time += 500
  limiter.pump()
  time += 500
  limiter.pump()
  await Promise.all([normal1, normal2])
  assert.equal(order[0], 'critical')
  limiter.stop()
})

test('stop rejects queued waiters', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 100, now: () => time, logger: silent })
  await limiter.acquire('chat')
  await limiter.acquire('chat')
  const queued = limiter.acquire('chat')
  limiter.stop()
  await assert.rejects(queued, /disposed/)
  assert.equal(limiter.snapshot().rejected, 1)
})

test('a null chat key only uses the global bucket', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 100, now: () => time, logger: silent })
  for (let index = 0; index < 10; index += 1) await limiter.acquire(null)
  assert.equal(limiter.snapshot().queueDepth, 0)
})

// ---------------------------------------------------------------------------
// P2: queue timer must keep the process alive while waiters are pending
// ---------------------------------------------------------------------------

test('the refill timer stays referenced so a queued acquire resolves instead of the process exiting', () => {
  // The child uses a frozen clock, so only the limiter's own refill timer can
  // keep the event loop alive: a 20ms unref'd timer advances the clock and
  // pumps. With an unref'd refill timer Node would exit first (unsettled
  // top-level await, code 13) and never print "resolved".
  const limitsUrl = new URL('../lib/limits.mjs', import.meta.url).href
  const script = `
    const { createLimiter } = await import(${JSON.stringify(limitsUrl)})
    let time = 1_000_000
    const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 100, now: () => time })
    await limiter.acquire('chat')
    await limiter.acquire('chat')
    const pending = limiter.acquire('chat')
    setTimeout(() => {
      time += 1000
      limiter.pump()
    }, 20).unref()
    await pending
    limiter.stop()
    console.log('resolved')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(result.status, 0, `limiter child exited with ${result.status}: ${result.stderr}`)
  assert.match(result.stdout, /resolved/)
})

// ---------------------------------------------------------------------------
// P2: LRU eviction of chat buckets
// ---------------------------------------------------------------------------

test('chat buckets are evicted least-recently-used, not first-in-first-out', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 1, globalPerSecond: 100_000, maxChatBuckets: 2, now: () => time, logger: silent })

  await limiter.acquire('a') // a: empty bucket
  await limiter.acquire('b') // b: empty bucket
  assert.equal(limiter.snapshot().chatBuckets, 2)
  assert.equal(limiter.snapshot().maxChatBuckets, 2)

  time += 1000
  await limiter.acquire('a') // refills a and makes it the most recently used
  await limiter.acquire('c') // a new bucket must evict b (LRU), not a (FIFO would evict a)
  assert.equal(limiter.snapshot().chatBuckets, 2)

  let resolved = false
  const pending = limiter.acquire('a').then(() => {
    resolved = true
  })
  await tick()
  assert.equal(resolved, false, 'a recently used chat keeps its depleted bucket')
  assert.equal(limiter.snapshot().queueDepth, 1)

  time += 1000
  limiter.pump()
  await pending
  limiter.stop()
})

test('the default chat bucket bound keeps memory at 500 buckets', async () => {
  const limiter = createLimiter({ perChatPerSecond: 10, globalPerSecond: 100_000, logger: silent })
  for (let index = 0; index < 600; index += 1) await limiter.acquire(`chat-${index}`)
  assert.equal(limiter.snapshot().maxChatBuckets, 500)
  assert.equal(limiter.snapshot().chatBuckets, 500)
  limiter.stop()
})

// ---------------------------------------------------------------------------
// P2: waitFor() is a read-only estimate
// ---------------------------------------------------------------------------

test('waitFor() estimates the refill delay without creating, refilling or evicting buckets', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 1, globalPerSecond: 100, maxChatBuckets: 2, now: () => time, logger: silent })

  assert.equal(limiter.snapshot().chatBuckets, 0)
  assert.equal(limiter.waitFor('never-seen'), 0, 'a missing bucket would be created full of tokens')
  assert.equal(limiter.snapshot().chatBuckets, 0, 'waitFor must not create buckets')

  await limiter.acquire('a')
  assert.equal(limiter.waitFor('a'), 1000, 'a depleted chat needs the full refill')
  time += 500
  assert.equal(limiter.waitFor('a'), 500)
  assert.equal(limiter.snapshot().chatBuckets, 1, 'waitFor must not change the bucket map')

  await limiter.acquire('b') // map is now {a, b} at the limit
  assert.equal(limiter.waitFor('a'), 500, 'a still holds its partially refilled bucket')
  assert.equal(limiter.waitFor('unknown'), 0)
  assert.equal(limiter.waitFor('a'), 500, 'probing an unknown chat must not evict the LRU bucket')
  assert.equal(limiter.snapshot().chatBuckets, 2)
  limiter.stop()
})

// ---------------------------------------------------------------------------
// 1.14: hard queue cap (reject instead of unbounded growth)
// ---------------------------------------------------------------------------

test('acquire rejects with MAX_LIMITER_QUEUE_FULL once maxQueue waiters are queued', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 1, globalPerSecond: 1000, maxQueue: 2, now: () => time, logger: silent })
  await limiter.acquire('chat') // consumes the only per-chat token
  const first = limiter.acquire('chat')
  const second = limiter.acquire('chat')
  await tick()
  assert.equal(limiter.snapshot().queueDepth, 2)
  assert.equal(limiter.snapshot().maxQueue, 2, 'snapshot echoes the configured cap')

  await assert.rejects(limiter.acquire('chat'), (error) => {
    assert.equal(error.code, 'MAX_LIMITER_QUEUE_FULL')
    assert.equal(error.retryable, true, 'callers (outbox) retry this failure')
    assert.match(error.message, /queue is full/)
    return true
  })
  assert.equal(limiter.snapshot().queueDepth, 2, 'a rejected acquire does not grow the queue')
  assert.equal(limiter.snapshot().queueFull, 1)
  assert.equal(limiter.snapshot().waits, 2, 'only admitted requests count as waiters')

  // A freed slot admits the next request again.
  time += 1000
  limiter.pump()
  await first
  assert.equal(limiter.snapshot().queueDepth, 1)
  const fourth = limiter.acquire('chat')
  assert.equal(limiter.snapshot().queueDepth, 2)
  const secondRejected = assert.rejects(second, /disposed/)
  const fourthRejected = assert.rejects(fourth, /disposed/)
  limiter.stop()
  await Promise.all([secondRejected, fourthRejected])
})

test('documented option defaults match the implementation', () => {
  const limiter = createLimiter({ logger: silent })
  const snapshot = limiter.snapshot()
  assert.equal(snapshot.perChatPerSecond, 2)
  assert.equal(snapshot.globalPerSecond, 30)
  assert.equal(snapshot.maxChatBuckets, 500)
  assert.equal(snapshot.maxQueue, 1000)
  limiter.stop()
})

test('the refill timer is kept while waiters are pending and cleared when the queue drains', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 1, globalPerSecond: 100, now: () => time, logger: silent })
  await limiter.acquire('chat') // consumes the only per-chat token
  let resolved = false
  const pending = limiter.acquire('chat').then(() => {
    resolved = true
  })
  await tick()
  assert.equal(limiter.snapshot().timerActive, true, 'a pending waiter keeps a refill timer')
  assert.equal(resolved, false)

  time += 1000
  limiter.pump()
  await pending
  assert.equal(resolved, true)
  assert.equal(limiter.snapshot().timerActive, false, 'an empty queue leaves no timer behind')
  limiter.stop()
})

// ---------------------------------------------------------------------------
// 1.14: O(n) selection must keep priority/FIFO fairness
// ---------------------------------------------------------------------------

test('linear-scan selection keeps critical-first and FIFO fairness', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 1, globalPerSecond: 1000, now: () => time, logger: silent })
  await limiter.acquire('a')
  await limiter.acquire('b')
  await limiter.acquire('c') // every chat starts depleted
  const order = []
  const first = limiter.acquire('a').then(() => order.push('first-a'))
  const second = limiter.acquire('b').then(() => order.push('second-b'))
  const third = limiter.acquire('a').then(() => order.push('third-a'))
  const critical = limiter.acquire('c', PRIORITY.critical).then(() => order.push('critical-c'))
  await tick()
  assert.equal(limiter.snapshot().queueDepth, 4, 'all four wait for a refill')

  time += 1000 // every bucket is eligible again
  limiter.pump()
  await tick()
  assert.deepEqual(order, ['critical-c', 'first-a', 'second-b'], 'critical jumps ahead, then FIFO order')

  // third-a shares a chat with first-a, so its per-chat budget is gone again.
  time += 1000
  limiter.pump()
  await Promise.all([first, second, third, critical])
  assert.deepEqual(order, ['critical-c', 'first-a', 'second-b', 'third-a'])
  limiter.stop()
})

test('pump selects with a linear scan instead of sorting the wait queue', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 50, globalPerSecond: 1, now: () => time, logger: silent })
  await limiter.acquire(null) // exhausts the single global token
  const pending = []
  for (let index = 0; index < 200; index += 1) pending.push(limiter.acquire(`chat-${index % 5}`))
  const settled = Promise.allSettled(pending)
  await tick()
  assert.equal(limiter.snapshot().queueDepth, 200)

  const originalSort = Array.prototype.sort
  let sortCalls = 0
  Array.prototype.sort = function patchedSort(...args) {
    sortCalls += 1
    return originalSort.apply(this, args)
  }
  try {
    time += 1000
    limiter.pump()
  } finally {
    Array.prototype.sort = originalSort
  }
  assert.equal(sortCalls, 0, 'selection must not sort the queue')
  assert.equal(limiter.snapshot().queueDepth, 199, 'exactly one request was admitted by the wake-up')
  limiter.stop()
  await settled
})

// ---------------------------------------------------------------------------
// 1.14: LRU eviction must not reset an active chat's rate limit
// ---------------------------------------------------------------------------

test('eviction skips a chat that has queued waiters (soft overflow)', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 1, globalPerSecond: 1000, maxChatBuckets: 1, now: () => time, logger: silent })
  await limiter.acquire('active') // depleted
  let resolved = false
  const pending = limiter.acquire('active').then(() => {
    resolved = true
  })
  await tick()
  assert.equal(limiter.snapshot().queueDepth, 1)

  await limiter.acquire('new-chat') // cannot evict the only bucket: it has a waiter
  assert.equal(limiter.snapshot().chatBuckets, 2, 'soft overflow is preferred to resetting the rate limit')
  await tick()
  assert.equal(resolved, false, 'the active chat is still gated')

  time += 1000
  limiter.pump()
  await pending
  assert.equal(resolved, true)
  limiter.stop()
})

test('a recently used chat keeps its rate limit after its bucket is evicted', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 100_000, maxChatBuckets: 2, now: () => time, logger: silent })
  await limiter.acquire('hot')
  await limiter.acquire('hot') // hot is depleted until t + 500ms
  await limiter.acquire('cold')
  await limiter.acquire('other') // evicts idle hot (LRU), but its token state is retired
  assert.equal(limiter.snapshot().chatBuckets, 2)
  assert.equal(limiter.snapshot().retiredChatBuckets, 1)

  let resolved = false
  const pending = limiter.acquire('hot').then(() => {
    resolved = true
  })
  await tick()
  assert.equal(resolved, false, 'the re-created bucket inherits the previous send time')
  assert.equal(limiter.snapshot().queueDepth, 1)

  time += 500
  limiter.pump()
  await pending
  assert.equal(resolved, true)
  limiter.stop()
})

test('an actively queued chat keeps its 2/s limit across 600 other chats', async () => {
  let time = 1_000_000
  const limiter = createLimiter({ perChatPerSecond: 2, globalPerSecond: 1_000_000, now: () => time, logger: silent })
  await limiter.acquire('hot')
  await limiter.acquire('hot') // next hot request must wait until t + 500ms
  let resolved = false
  const pending = limiter.acquire('hot').then(() => {
    resolved = true
  })
  await tick()
  assert.equal(limiter.snapshot().queueDepth, 1)

  for (let index = 0; index < 600; index += 1) await limiter.acquire(`chat-${index}`)
  await tick()
  assert.equal(limiter.snapshot().chatBuckets, 500, 'the active chat keeps its bucket inside the bound')
  assert.equal(limiter.snapshot().queueDepth, 1)
  assert.equal(resolved, false, 'eviction pressure did not reset the hot chat budget')

  time += 500
  limiter.pump()
  await pending
  assert.equal(resolved, true)
  limiter.stop()
})
