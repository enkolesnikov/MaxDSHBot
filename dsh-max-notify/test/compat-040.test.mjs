import test from 'node:test'
import assert from 'node:assert/strict'
import { searchSessionsCompat } from '../lib/session-search.mjs'
import { workspaceDirectory, workspaceIdForPath } from '../lib/workspace-compat.mjs'

test('searchSessionsCompat uses the legacy unary search when present', async () => {
  const calls = []
  const controller = {
    async search(request, signal) {
      calls.push({ request, hasSignal: signal instanceof AbortSignal })
      return { items: [{ sessionId: 's1', snippet: 'hit' }], hasMore: true }
    },
  }
  const result = await searchSessionsCompat(controller, 'query')
  assert.deepEqual(result, { ok: true, items: [{ sessionId: 's1', snippet: 'hit' }], hasMore: true })
  assert.deepEqual(calls[0].request, { query: 'query' })
  assert.equal(calls[0].hasSignal, true)
})

test('searchSessionsCompat collects matches and done from DSH 0.4 searchStream', async () => {
  const controller = {
    async *searchStream(request, signal) {
      assert.deepEqual(request, { query: 'x' })
      assert.equal(signal instanceof AbortSignal, true)
      yield { type: 'matches', items: [{ sessionId: 'a', snippet: 'one' }] }
      yield { type: 'matches', items: [{ sessionId: 'b', snippet: 'two' }] }
      yield { type: 'done', hasMore: true, available: true, complete: true }
    },
  }
  const result = await searchSessionsCompat(controller, 'x')
  assert.equal(result.ok, true)
  assert.equal(result.hasMore, true)
  assert.deepEqual(result.items.map((item) => item.sessionId), ['a', 'b'])
})

test('searchSessionsCompat reports an unavailable search index as an error', async () => {
  const controller = {
    async *searchStream() {
      yield { type: 'done', hasMore: false, available: false, complete: false }
    },
  }
  const result = await searchSessionsCompat(controller, 'x')
  assert.equal(result.ok, false)
  assert.match(result.error, /индекс/)
})

test('workspaceDirectory supports DSH 0.4 environments and legacy workspace.path', () => {
  const registry = {
    environments: {
      mainDirectory: (id) => (id === 'env-1' ? '/work/new' : undefined),
    },
  }
  assert.equal(workspaceDirectory(registry, { defaultEnvironmentId: 'env-1' }), '/work/new')
  assert.equal(workspaceDirectory({}, { path: '/work/old' }), '/work/old')
  assert.equal(workspaceDirectory(registry, {}), undefined)
})

test('workspaceIdForPath resolves a workspace and tolerates older registries', async () => {
  assert.equal(await workspaceIdForPath({}, '/work'), undefined)
  assert.equal(
    await workspaceIdForPath({ resolveByPath: async (path) => (path === '/work' ? { id: 'ws-1' } : undefined) }, '/work'),
    'ws-1',
  )
  assert.equal(await workspaceIdForPath({ resolveByPath: async () => { throw new Error('missing') } }, '/nope'), undefined)
})
