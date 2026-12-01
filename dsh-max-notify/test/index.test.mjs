import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format } from 'node:util'
import {
  createFakeClient as createSharedClient,
  createFakeCtx as createSharedCtx,
  tick,
} from './helpers/fakes.mjs'

// Keep test state away from the live plugin state file.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-max-notify-test-home-'))

const { apply, normalizeConfig, isTopLevelSession } = await import('../index.js')
const { isTopLevelSession: isTopLevelSessionFromLib } = await import('../lib/session-kind.mjs')
const { SETTINGS_KEYS } = await import('../lib/settings.mjs')

// Isolate durable state/outbox per test: a queued item from one test must not
// be retried by another test's plugin instance.
test.beforeEach(() => {
  rmSync(join(process.env.DSH_HOME, 'max-notify'), { recursive: true, force: true })
})

// Index tests exercise the pre-fiber host context: `effect` is absent on purpose
// (index.js only wires polling/teardown when the host provides it and otherwise
// takes the legacy synchronous path), so the shared ctx is created without it.
const createFakeCtx = (options = {}) => createSharedCtx({ withEffect: false, ...options })

/**
 * Shared transport double plus the two contracts this file pins: an unexpected
 * `getChat` throws (fail closed) and uploads answer with a local `tok-N` token.
 */
function createFakeClient({ getChat } = {}) {
  const uploads = []
  const client = createSharedClient({
    uploads,
    getChat: getChat ?? (async () => {
      throw new Error('getChat was not expected in this test')
    }),
    uploadMedia: async ({ filePath, type }) => {
      uploads.push({ filePath, type })
      return { token: `tok-${uploads.length}`, type }
    },
  })
  // The pre-fiber context makes index.js start the plugin directly, and
  // bot.start() only polls when `client.getUpdates` exists. The local double
  // deliberately omitted that method so the poller stayed inert; keep it.
  delete client.getUpdates
  return client
}

function session(id = 'session-1', header = { cwd: '/path/to/MaxBot' }) {
  return { id, header }
}

/** Session events are enveloped as { type, seq, time, data }. */
let seq = 0
function evt(type, data) {
  seq += 1
  return { type, seq, time: Date.now(), data }
}

function assistantEvent(turn, step, text) {
  return evt('assistant/message', {
    turn,
    step,
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })
}

test('normalizeConfig applies defaults, env fallbacks and clamps', () => {
  const previous = { token: process.env.MAX_BOT_TOKEN, chat: process.env.MAX_CHAT_ID }
  delete process.env.MAX_BOT_TOKEN
  delete process.env.MAX_CHAT_ID
  try {
    const config = normalizeConfig({ botToken: 't', chatId: 123, maxChars: 99999, format: 'HTML' })
    assert.equal(config.botToken, 't')
    assert.equal(config.chatId, '123')
    assert.equal(config.maxChars, 4000)
    assert.equal(config.format, 'html')
    assert.equal(config.notify, true)
    assert.equal(config.dryRun, false)

    process.env.MAX_BOT_TOKEN = 'env-token'
    process.env.MAX_CHAT_ID = '42'
    const fromEnv = normalizeConfig({})
    assert.equal(fromEnv.botToken, 'env-token')
    assert.equal(fromEnv.chatId, '42')
  } finally {
    if (previous.token === undefined) delete process.env.MAX_BOT_TOKEN
    else process.env.MAX_BOT_TOKEN = previous.token
    if (previous.chat === undefined) delete process.env.MAX_CHAT_ID
    else process.env.MAX_CHAT_ID = previous.chat
  }
})

test('isTopLevelSession filters subagent children', () => {
  assert.equal(isTopLevelSession(session(undefined, {})), true)
  assert.equal(isTopLevelSession(session(undefined, { origin: 'subagent' })), false)
  assert.equal(isTopLevelSession(session(undefined, { delegationDepth: 2 })), false)
  assert.equal(isTopLevelSession(session(undefined, { delegationDepth: 0 })), true)
})

test('isTopLevelSession is re-exported from the shared session-kind module', () => {
  assert.equal(isTopLevelSession, isTopLevelSessionFromLib)
})

test('forwards exactly one message per completed turn with the last assistant text', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '123456789' }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'Промежуточный шаг'))
  emit('session/event', s, assistantEvent(1, 2, 'Финальный ответ'))
  assert.equal(client.sent.length, 0)
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.equal(client.sent.length, 1)
  assert.equal(client.sent[0].chatId, '123456789')
  assert.match(client.sent[0].text, /Финальный ответ$/)
  assert.match(client.sent[0].text, /^🕒 \d\d:\d\d · MaxBot\n\n/)
})

test('does not forward when no assistant text was seen or the turn number does not match', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1' }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()
  assert.equal(client.sent.length, 0)

  emit('session/event', s, evt('turn/start', { turn: 2 }))
  emit('session/event', s, assistantEvent(2, 1, 'hello'))
  emit('session/event', s, evt('turn/end', { turn: 3, reason: { kind: 'completed' } }))
  await tick()
  assert.equal(client.sent.length, 0)
})

test('skips subagent sessions by default and forwards them when enabled', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1' }, { createClient: () => client })
  const child = session('session-child', { origin: 'subagent', delegationDepth: 1 })

  emit('session/event', child, evt('turn/start', { turn: 1 }))
  emit('session/event', child, assistantEvent(1, 1, 'child result'))
  emit('session/event', child, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()
  assert.equal(client.sent.length, 0)

  const second = createFakeCtx()
  const secondClient = createFakeClient()
  apply(second.ctx, { botToken: 't', chatId: '1', includeSubagents: true }, { createClient: () => secondClient })
  second.emit('session/event', child, evt('turn/start', { turn: 2 }))
  second.emit('session/event', child, assistantEvent(2, 1, 'child result'))
  second.emit('session/event', child, evt('turn/end', { turn: 2, reason: { kind: 'completed' } }))
  await tick()
  assert.equal(secondClient.sent.length, 1)
})

test('dry-run logs instead of sending and abnormal reasons are marked in the header', async () => {
  const { ctx, emit, logs } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', dryRun: true }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'partial'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'aborted', reason: 'user' } }))
  await tick()

  assert.equal(client.sent.length, 0)
  assert.ok(logs.some(([level, message]) => level === 'info' && String(message).includes('[dry-run]')))
})

test('missing credentials leave the plugin inert instead of throwing', () => {
  const { ctx, logs, listenerCount } = createFakeCtx()
  assert.doesNotThrow(() => apply(ctx, { enabled: false }))
  assert.equal(listenerCount('session/event'), 0)
  assert.ok(logs.some(([level]) => level === 'info'))

  const second = createFakeCtx()
  assert.doesNotThrow(() => apply(second.ctx, {}))
  assert.equal(second.listenerCount('session/event'), 0)
  assert.ok(second.logs.some(([level, message]) => level === 'warn' && String(message).includes('token')))
})

test('transport errors are logged and do not break the event pipeline', async () => {
  const { ctx, emit, logs } = createFakeCtx()
  const failing = {
    async sendMessage() {
      throw new Error('network is down')
    },
  }
  apply(ctx, { botToken: 't', chatId: '1' }, { createClient: () => failing })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'reply'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.ok(
    logs.some(
      ([level, ...args]) => level === 'warn' && args.some((arg) => String(arg).includes('network is down')),
    ),
  )
})

test('skips interrupted/forked turn endings by default (stale restore closers)', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1' }, { createClient: () => client })
  const s = session()

  for (const kind of ['interrupted', 'forked']) {
    emit('session/event', s, evt('turn/start', { turn: 1 }))
    emit('session/event', s, assistantEvent(1, 1, 'stale text'))
    emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind } }))
  }
  await tick()
  assert.equal(client.sent.length, 0)

  emit('session/event', s, evt('turn/start', { turn: 2 }))
  emit('session/event', s, assistantEvent(2, 1, 'fresh text'))
  emit('session/event', s, evt('turn/end', { turn: 2, reason: { kind: 'completed' } }))
  await tick()
  assert.equal(client.sent.length, 1)
})

test('uses the session title in the header when the title service is available', async () => {
  const { ctx, emit } = createFakeCtx({ sessionTitle: 'Настройка MAX' })
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1' }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'done'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.equal(client.sent.length, 1)
  assert.match(client.sent[0].text, /^🕒 \d\d:\d\d · Настройка MAX\n\ndone$/)
})

test('allowlist lets a dialog with the allowed user through and sends once', async () => {
  const { ctx, emit } = createFakeCtx()
  const calls = []
  const client = createFakeClient({
    getChat: async (chatId) => {
      calls.push(chatId)
      return { type: 'dialog', chat_id: 123456789, dialog_with_user: { user_id: 987654321 } }
    },
  })
  apply(ctx, { botToken: 't', chatId: '123456789', allowedUserIds: ['987654321'] }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'allowed reply'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.equal(client.sent.length, 1)
  assert.deepEqual(calls, ['123456789'])
})

test('allowlist blocks a dialog with another user (fail closed)', async () => {
  const { ctx, emit, logs } = createFakeCtx()
  const client = createFakeClient({
    getChat: async () => ({ type: 'dialog', dialog_with_user: { user_id: 999 } }),
  })
  apply(ctx, { botToken: 't', chatId: '123456789', allowedUserIds: ['987654321'] }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'secret'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.equal(client.sent.length, 0)
  assert.ok(logs.some(([level, ...args]) => level === 'warn' && args.some((a) => String(a).includes('not in allowedUserIds'))))
})

test('an explicitly allowlisted chat skips chat resolution', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient({
    getChat: async () => {
      throw new Error('getChat must not be called for an allowlisted chat')
    },
  })
  apply(ctx, { botToken: 't', chatId: '123456789', allowedChatIds: ['123456789'] }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'chat-allowed'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.equal(client.sent.length, 1)
})

test('userId target must be in allowedUserIds', async () => {
  const makeTurn = (config) => {
    const fake = createFakeCtx()
    const client = createFakeClient()
    apply(fake.ctx, { botToken: 't', allowedUserIds: ['987654321'], ...config }, { createClient: () => client })
    const s = session()
    fake.emit('session/event', s, evt('turn/start', { turn: 1 }))
    fake.emit('session/event', s, assistantEvent(1, 1, 'text'))
    fake.emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    return { client, fake }
  }

  const allowed = makeTurn({ userId: '987654321' })
  await tick()
  assert.equal(allowed.client.sent.length, 1)

  const denied = makeTurn({ userId: '1' })
  await tick()
  assert.equal(denied.client.sent.length, 0)
  assert.ok(denied.fake.logs.some(([, ...args]) => args.some((a) => String(a).includes('not in allowedUserIds'))))
})

test('null chatId/userId are treated as absent by the startup guard', () => {
  const { ctx, logs, listenerCount } = createFakeCtx()
  assert.doesNotThrow(() => apply(ctx, { botToken: 't', chatId: null, userId: null }))
  assert.equal(listenerCount('session/event'), 0)
  assert.ok(logs.some(([level, message]) => level === 'warn' && String(message).includes('no MAX target')))
})

test('null chatId falls back to userId and never leaks into the send params', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: null, userId: '777' }, { createClient: () => client })
  const s = session('session-null-chat')

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'userId fallback'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  assert.equal(client.sent.length, 1)
  assert.equal(client.sent[0].userId, '777')
  assert.equal(client.sent[0].chatId, undefined)
})

test('startup log carries all nine format arguments (transport, cost-meter, digest)', () => {
  const { ctx, logs } = createFakeCtx()
  apply(ctx, {
    botToken: 't',
    chatId: '42',
    digestEnabled: true,
    digestTime: '09:15',
  })

  const entry = logs.find(
    ([level, message]) => level === 'info' && String(message).includes('forwarding each agent reply to MAX'),
  )
  assert.ok(entry, 'startup log expected')
  const [, message, ...args] = entry
  // Regression for "6 placeholders, 9 args": every argument must be consumed.
  assert.equal((String(message).match(/%s/g) ?? []).length, args.length)
  assert.equal(args.length, 9)

  const text = format(String(message), ...args)
  assert.match(text, /^forwarding each agent reply to MAX chat 42 as markdown/)
  assert.match(text, /; remote control off/)
  assert.match(text, /; outbox on/)
  assert.match(text, /; cost-meter on/)
  assert.match(text, /; long polling/)
  assert.match(text, /; digest at 09:15/)
})

test('chat verification failure blocks sending (fail closed)', async () => {
  const { ctx, emit, logs } = createFakeCtx()
  const client = createFakeClient({
    getChat: async () => {
      throw new Error('network down')
    },
  })
  apply(ctx, { botToken: 't', chatId: '123456789', allowedUserIds: ['987654321'] }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'text'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.equal(client.sent.length, 0)
  assert.ok(logs.some(([level, ...args]) => level === 'warn' && args.some((a) => String(a).includes('cannot verify chat'))))
})

test('numeric allowedUserIds from YAML are accepted (numbers, not just strings)', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient({
    getChat: async () => ({ type: 'dialog', dialog_with_user: { user_id: 987654321 } }),
  })
  const config = normalizeConfig({ botToken: 't', chatId: 123456789, allowedUserIds: [987654321] })
  assert.deepEqual(config.allowedUserIds, ['987654321'])
  assert.deepEqual(config.allowedChatIds, [])
  apply(ctx, { botToken: 't', chatId: '123456789', allowedUserIds: [987654321] }, { createClient: () => client })
  const s = session()

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'numeric allowlist'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick()

  assert.equal(client.sent.length, 1)
})

test('images referenced in the final answer are attached to the MAX message', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-max-final-image-'))
  const png = join(workspace, 'plot.png')
  writeFileSync(png, Buffer.from('89504e470d0a1a0a', 'hex'))
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', forwardImages: true, buttons: false }, { createClient: () => client })
  const s = session('session-image', { cwd: workspace })

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, `Готово:\n\n![график](${png})`))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  assert.equal(client.sent.length, 1)
  assert.deepEqual(client.uploads, [{ filePath: png, type: 'image' }])
  const attachments = client.sent[0].attachments ?? []
  assert.ok(
    attachments.some((item) => item.type === 'image' && item.payload?.token === 'tok-1'),
    'image attachment expected',
  )
})

test('images inside code fences are not forwarded', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-max-final-image-code-'))
  const png = join(workspace, 'plot.png')
  writeFileSync(png, Buffer.from('89504e470d0a1a0a', 'hex'))
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', forwardImages: true, buttons: false }, { createClient: () => client })
  const s = session('session-image-code', { cwd: workspace })

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'пример кода:\n\n```\n![x](plot.png)\n```'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  assert.equal(client.sent.length, 1)
  assert.equal(client.uploads.length, 0)
  assert.equal(client.sent[0].attachments, undefined)
})

test('image blocks from tool results are attached to the final message once', async () => {
  const services = {
    attachments: {
      async readImage(ref) {
        return { ref, data: new Uint8Array([1, 2, 3, 4]) }
      },
    },
  }
  const { ctx, emit } = createFakeCtx({ services })
  const client = createFakeClient()
  apply(
    ctx,
    { botToken: 't', chatId: '1', forwardToolImages: true, buttons: false },
    { createClient: () => client },
  )
  const s = session('session-tool-image', { cwd: '/work' })

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit(
    'session/event',
    s,
    evt('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        content: [
          { type: 'text', text: '<content>image</content>' },
          { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', name: 'shot.png' } },
        ],
      },
    }),
  )
  emit('session/event', s, assistantEvent(1, 2, 'готово'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  assert.equal(client.uploads.length, 1)
  assert.equal(client.uploads[0].type, 'image')
  const attachments = client.sent.at(-1).attachments ?? []
  assert.ok(attachments.some((item) => item.type === 'image' && item.payload?.token))
})

test('tool images are ignored when forwardToolImages is off', async () => {
  const services = { attachments: { async readImage(ref) { return { ref, data: new Uint8Array([1]) } } } }
  const { ctx, emit } = createFakeCtx({ services })
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', forwardToolImages: false, buttons: false }, { createClient: () => client })
  const s = session('session-tool-image-off', { cwd: '/work' })

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, evt('tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'image', attachment: { attachmentId: 'x' } }] } }))
  emit('session/event', s, assistantEvent(1, 2, 'готово'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  assert.equal(client.uploads.length, 0)
})


test('remote control is fail-closed without an allowlist', () => {
  const { ctx, logs, listenerCount } = createFakeCtx()
  apply(ctx, { botToken: 't', chatId: '1' })
  assert.equal(listenerCount('approval/request'), 0)
  assert.equal(listenerCount('user-questions/request'), 0)
  assert.ok(
    logs.some(([level, ...args]) => level === 'warn' && args.some((arg) => String(arg).includes('remote control disabled'))),
  )
})

test('allowUnlistedUsers explicitly re-enables remote control', () => {
  const { ctx, listenerCount } = createFakeCtx()
  apply(ctx, { botToken: 't', chatId: '1', allowUnlistedUsers: true })
  assert.equal(listenerCount('approval/request'), 1)
  assert.equal(listenerCount('user-questions/request'), 1)
})

test('a final reply is queued in the outbox when MAX is down and delivered later', async () => {
  const failing = {
    async sendMessage() {
      throw new Error('MAX is down')
    },
  }
  const first = createFakeCtx()
  apply(first.ctx, { botToken: 't', chatId: '1' }, { createClient: () => failing })
  const s = session('session-outbox')
  first.emit('session/event', s, evt('turn/start', { turn: 1 }))
  first.emit('session/event', s, assistantEvent(1, 1, 'ответ переживёт сбой'))
  first.emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  const outboxFile = join(process.env.DSH_HOME, 'max-notify', 'outbox.json')
  const queued = JSON.parse(readFileSync(outboxFile, 'utf8'))
  assert.ok(queued.pending.length >= 1)

  const second = createFakeCtx()
  const client = createFakeClient()
  apply(second.ctx, { botToken: 't', chatId: '1' }, { createClient: () => client })
  await tick(80)
  assert.equal(client.sent.length, 1)
  assert.match(client.sent[0].text, /ответ переживёт сбой/)
})

test('replaying the same turn after a reload does not duplicate the final reply', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1' }, { createClient: () => client })
  const s = session('session-replay')
  const start = evt('turn/start', { turn: 1 })
  const message = assistantEvent(1, 1, 'один раз')
  const end = evt('turn/end', { turn: 1, reason: { kind: 'completed' } })

  for (const event of [start, message, end, start, message, end]) emit('session/event', s, event)
  await tick(60)
  assert.equal(client.sent.length, 1)
})

test('configured preset buttons are attached under the final reply', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(
    ctx,
    {
      botToken: 't',
      chatId: '1',
      buttonsPresets: [
        { label: 'Ещё вариант', prompt: 'дай ещё вариант' },
        { label: 'Объясни', prompt: 'объясни подробнее' },
      ],
    },
    { createClient: () => client },
  )
  const s = session('session-presets')
  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'готово'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  const keyboard = (client.sent.at(-1).attachments ?? []).find((item) => item.type === 'inline_keyboard')
  const flat = (keyboard?.payload?.buttons ?? []).flat()
  const labels = flat.map((button) => button.text)
  assert.ok(labels.includes('Ещё вариант'))
  assert.ok(labels.includes('Объясни'))
  const preset = flat.find((button) => button.text === 'Ещё вариант')
  assert.equal(JSON.parse(preset.payload).a, 'preset')
})

test('cost/budget config keys normalize with safe defaults', () => {
  const base = normalizeConfig({ botToken: 't', chatId: '1' })
  assert.equal(base.costMeterEnabled, true)
  assert.equal(base.budgetAlertEnabled, true)
  assert.deepEqual(base.budgetAlertThresholds, [80, 100])
  const custom = normalizeConfig({ botToken: 't', chatId: '1', budgetAlertThresholds: ['90', 50, 50], costMeterFile: '/tmp/l.json' })
  assert.deepEqual(custom.budgetAlertThresholds, [50, 90])
  assert.equal(custom.costMeterFile, '/tmp/l.json')
})

function webhookRequest({ secret, update, method = 'POST' } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.headers = secret === undefined ? {} : { 'x-max-bot-api-secret': secret }
  req.destroy = () => {}
  queueMicrotask(() => {
    req.emit('data', Buffer.from(JSON.stringify(update)))
    req.emit('end')
  })
  return req
}

function webhookResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(value) {
      this.body = String(value ?? '')
    },
  }
}

test('webhook transport registers a route and processes an update idempotently', async () => {
  const routes = []
  const prompts = []
  const services = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    sessionController: {
      async list() {
        return { items: [{ sessionId: 'session-webhook', running: true, blank: false, cwd: '/work', updatedAt: 1 }] }
      },
      async prompt(request) {
        prompts.push(request)
      },
    },
  }
  const { ctx } = createFakeCtx({ services })
  const client = createFakeClient()
  apply(
    ctx,
    {
      botToken: 't',
      chatId: '1',
      allowedUserIds: ['987654321'],
      transport: 'webhook',
      webhookSecret: 's3cret-0123456789abcdef0123456789',
      webhookPublicUrl: 'https://example.test/max/webhook',
    },
    { createClient: () => client },
  )

  const webhookRoute = routes.find((route) => route.path === '/max/webhook')
  assert.ok(webhookRoute)
  assert.equal(webhookRoute.kind, 'exact')

  const update = {
    update_type: 'message_created',
    chat_id: 1,
    message: {
      sender: { user_id: 987654321 },
      recipient: { chat_id: 1 },
      body: { text: 'привет из вебхука', mid: 'wh-mid-1', attachments: [] },
    },
  }
  const first = webhookResponse()
  await webhookRoute.handler(webhookRequest({ secret: 's3cret-0123456789abcdef0123456789', update }), first)
  await tick(40)
  assert.equal(first.statusCode, 200)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].content[0].text, 'привет из вебхука')

  const replay = webhookResponse()
  await webhookRoute.handler(webhookRequest({ secret: 's3cret-0123456789abcdef0123456789', update }), replay)
  await tick(40)
  assert.equal(replay.statusCode, 200)
  assert.equal(prompts.length, 1)

  const rejected = webhookResponse()
  await webhookRoute.handler(webhookRequest({ secret: 'wrong-0123456789abcdef0123456789', update }), rejected)
  assert.equal(rejected.statusCode, 401)
  assert.equal(prompts.length, 1)
})

test('final replies are threaded under the session anchor', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', buttons: false, minIntervalMs: 0 }, { createClient: () => client })
  const s = session('session-thread')

  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, 'первый ответ'))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(40)
  emit('session/event', s, evt('turn/start', { turn: 2 }))
  emit('session/event', s, assistantEvent(2, 1, 'второй ответ'))
  emit('session/event', s, evt('turn/end', { turn: 2, reason: { kind: 'completed' } }))
  await tick(40)

  assert.equal(client.sent.length, 2)
  assert.equal(client.sent[0].link, undefined)
  assert.equal(client.sent[1].link?.type, 'reply')
  assert.equal(client.sent[1].link?.mid, 'mid-1')
})

test('threads can be disabled', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', buttons: false, threads: false, minIntervalMs: 0 }, { createClient: () => client })
  const s = session('session-no-thread')
  for (const turn of [1, 2]) {
    emit('session/event', s, evt('turn/start', { turn }))
    emit('session/event', s, assistantEvent(turn, 1, `ответ ${turn}`))
    emit('session/event', s, evt('turn/end', { turn, reason: { kind: 'completed' } }))
    await tick(30)
  }
  assert.equal(client.sent.length, 2)
  assert.equal(client.sent[0].link, undefined)
  assert.equal(client.sent[1].link, undefined)
})

test('markdown tables are attached as CSV and Markdown files', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', buttons: false, minIntervalMs: 0 }, { createClient: () => client })
  const s = session('session-table')
  const table = ['| Имя | Роль |', '| --- | --- |', '| Mew | админ |', '| Bot | помощник |'].join('\n')
  emit('session/event', s, evt('turn/start', { turn: 1 }))
  emit('session/event', s, assistantEvent(1, 1, `Вот таблица:\n\n${table}\n\nГотово.`))
  emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await tick(60)

  assert.equal(client.sent.length, 1)
  assert.doesNotMatch(client.sent[0].text, /\| Имя \|/)
  assert.match(client.sent[0].text, /таблица во вложении/)
  assert.deepEqual(client.uploads.map((item) => item.type), ['file', 'file'])
  const attachments = client.sent[0].attachments ?? []
  assert.equal(attachments.filter((item) => item.type === 'file').length, 2)
})

test('the settings API route is registered and persists the overlay', async () => {
  const routes = []
  const services = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    connection: {
      requestRejection: () => undefined,
    },
  }
  const { ctx } = createFakeCtx({ services })
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', allowedUserIds: ['987654321'] }, { createClient: () => client })

  const route = routes.find((item) => item.path === '/max-notify/settings.json')
  assert.ok(route)
  assert.equal(route.kind, 'exact')

  const getRes = webhookResponse()
  const getReq = new EventEmitter()
  getReq.method = 'GET'
  await route.handler(getReq, getRes)
  const payload = JSON.parse(getRes.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.values.threads, true)
  assert.equal(payload.values.nativeIncomingImages, true)

  const postRes = webhookResponse()
  const postReq = new EventEmitter()
  postReq.method = 'POST'
  postReq.destroy = () => {}
  setTimeout(() => {
    postReq.emit('data', Buffer.from(JSON.stringify({ mode: 'mute', threads: false, messageStyle: 'detailed', notifyJobs: true })))
    postReq.emit('end')
  }, 10)
  await route.handler(postReq, postRes)
  assert.equal(postRes.statusCode, 200)
  const saved = JSON.parse(postRes.body)
  assert.equal(saved.restartRequired, false)
  assert.equal(saved.values.mode, 'mute')
  assert.equal(saved.values.threads, false)
  assert.equal(saved.applied.mode, 'mute')
  assert.equal(saved.applied.messageStyle, 'detailed')
  assert.equal(saved.applied.notifyJobs, true)
})

/** A valid value for one SETTINGS_KEYS entry; `alt` picks a different valid one. */
function sampleSetting(definition, alt = false) {
  switch (definition.type) {
    case 'boolean':
      return alt ? definition.default : !definition.default
    case 'enum': {
      const index = definition.values.indexOf(definition.default)
      return definition.values[(index + (alt ? 2 : 1)) % definition.values.length]
    }
    case 'time':
      return alt ? '18:45' : '07:30'
    case 'quietHours':
      return alt ? { start: '22:00', end: '06:30' } : { start: '09:00', end: '18:00' }
    case 'integer':
      return alt ? definition.min : definition.min + 1
    case 'presets':
      return alt ? [] : [{ label: 'Статус', prompt: 'покажи статус' }]
    case 'string':
      return alt ? 'alt-voice' : 'sample-voice'
    default:
      throw new Error(`unhandled settings type ${definition.type}`)
  }
}

test('the settings API exposes and applies exactly the SETTINGS_KEYS allowlist', async () => {
  const routes = []
  const services = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    connection: {
      requestRejection: () => undefined,
    },
  }
  const { ctx } = createFakeCtx({ services })
  const client = createFakeClient()
  const rawConfig = { botToken: 't', chatId: '1', allowedUserIds: ['987654321'] }
  for (const [key, definition] of Object.entries(SETTINGS_KEYS)) rawConfig[key] = sampleSetting(definition)
  apply(ctx, rawConfig, { createClient: () => client })

  const route = routes.find((item) => item.path === '/max-notify/settings.json')
  assert.ok(route)

  async function getSettings() {
    const res = webhookResponse()
    const req = new EventEmitter()
    req.method = 'GET'
    await route.handler(req, res)
    assert.equal(res.statusCode, 200)
    return JSON.parse(res.body)
  }

  async function postSettings(patch) {
    const res = webhookResponse()
    const req = new EventEmitter()
    req.method = 'POST'
    req.destroy = () => {}
    setTimeout(() => {
      req.emit('data', Buffer.from(JSON.stringify(patch)))
      req.emit('end')
    }, 10)
    await route.handler(req, res)
    return { status: res.statusCode, body: JSON.parse(res.body) }
  }

  // GET: exactly the allowlist, no diagnostics-only config fields, values live.
  const initial = await getSettings()
  assert.equal(initial.ok, true)
  assert.deepEqual(Object.keys(initial.values).sort(), Object.keys(SETTINGS_KEYS).sort())
  const expected = normalizeConfig(rawConfig)
  for (const key of Object.keys(SETTINGS_KEYS)) {
    assert.deepEqual(initial.values[key], expected[key], `GET value for ${key}`)
  }
  for (const key of ['voiceEndpoint', 'voiceModel', 'autonomyEnabled']) {
    assert.equal(Object.hasOwn(initial.values, key), false, `${key} must not leak into the GUI draft`)
  }

  // POST: every allowlisted key is accepted, applied live and echoed back.
  const patch = {}
  for (const [key, definition] of Object.entries(SETTINGS_KEYS)) patch[key] = sampleSetting(definition, true)
  patch.voiceEndpoint = 'https://voice.example.test/v1' // diagnostics-only: ignored
  const posted = await postSettings(patch)
  assert.equal(posted.status, 200)
  assert.equal(posted.body.ok, true)
  assert.equal(posted.body.restartRequired, false)
  assert.deepEqual(Object.keys(posted.body.values).sort(), Object.keys(SETTINGS_KEYS).sort())
  for (const key of Object.keys(SETTINGS_KEYS)) {
    assert.deepEqual(posted.body.values[key], patch[key], `POST value for ${key}`)
    assert.deepEqual(posted.body.applied[key], patch[key], `POST applied for ${key}`)
  }
  assert.equal(Object.hasOwn(posted.body.values, 'voiceEndpoint'), false)
  assert.equal(Object.hasOwn(posted.body.applied, 'voiceEndpoint'), false)
  assert.ok(posted.body.ignored.some((line) => line.includes('voiceEndpoint')))

  const after = await getSettings()
  assert.deepEqual(Object.keys(after.values).sort(), Object.keys(SETTINGS_KEYS).sort())
  for (const key of Object.keys(SETTINGS_KEYS)) {
    assert.deepEqual(after.values[key], patch[key], `GET after save for ${key}`)
  }
})

test('a short final answer is also spoken when TTS is enabled', async () => {
  const originalFetch = globalThis.fetch
  let ttsRequests = 0
  globalThis.fetch = async () => {
    ttsRequests += 1
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/mpeg' },
      async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer },
    }
  }
  try {
    const { ctx, emit } = createFakeCtx()
    const client = createFakeClient()
    apply(ctx, {
      botToken: 't',
      chatId: '123456789',
      voiceTts: true,
      voiceTtsMode: 'always',
      voiceTtsEndpoint: 'https://tts.example.test/v1',
      voiceTtsApiKey: 'k',
    }, { createClient: () => client })
    const s = session()
    emit('session/event', s, evt('turn/start', { turn: 1 }))
    emit('session/event', s, assistantEvent(1, 1, 'Короткий ответ'))
    emit('session/event', s, evt('turn/end', { turn: 1, reason: { kind: 'completed' } }))
    await tick(30)
    assert.equal(ttsRequests, 1)
    const audio = client.sent.find((item) => item.attachments?.[0]?.type === 'audio')
    assert.ok(audio)
    assert.equal(client.uploads.at(-1).type, 'audio')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('webhook and settings routes wait for the webServer service (rc.2 ordering)', async () => {
  const routes = []
  const deferred = []
  const { ctx } = createFakeCtx()
  ctx.inject = (names, callback) => {
    deferred.push({ names, callback })
    return { dispose() {} }
  }
  ctx.get = (name) => {
    if (name === 'webServer') return { register: (route) => { routes.push(route); return () => {} } }
    if (name === 'connection') return { requestRejection: () => undefined }
    return undefined
  }
  const client = createFakeClient()
  apply(ctx, {
    botToken: 't',
    chatId: '123456789',
    allowedUserIds: ['987654321'],
    transport: 'webhook',
    webhookSecret: 's3cret-0123456789abcdef0123456789',
    webhookAutoSubscribe: false,
    webhookPublicUrl: 'https://example.test/max/webhook',
  }, { createClient: () => client })

  assert.equal(routes.length, 0)
  const webhookInjection = deferred.find((item) => item.names.includes('webServer') && item.names.length === 1)
  assert.ok(webhookInjection)
  webhookInjection.callback({
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => undefined },
  })
  const settingsInjection = deferred.find((item) => item.names.includes('connection'))
  assert.ok(settingsInjection)
  settingsInjection.callback({
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => undefined },
  })

  assert.ok(routes.some((route) => route.path === '/max/webhook'))
  assert.ok(routes.some((route) => route.path === '/max-notify/settings.json'))
})

test('all outbound paths obey the recipient allowlist (observer error too)', async () => {
  const { ctx, emit } = createFakeCtx()
  const client = createFakeClient({
    getChat: async () => ({ type: 'dialog', dialog_with_user: { user_id: 999 } }),
  })
  apply(ctx, { botToken: 't', chatId: '123456789', allowedUserIds: ['987654321'] }, { createClient: () => client })
  emit('agent/error', { agent: { session: { id: 's1', header: {} } }, turn: 1, step: 1, error: new Error('boom') })
  await tick(30)
  assert.equal(client.sent.length, 0)
})

test('webhook secrets shorter than 32 chars are rejected at normalization', () => {
  const weak = normalizeConfig({ botToken: 't', chatId: '1', transport: 'webhook', webhookSecret: 'short' })
  assert.equal(weak.webhookSecret, undefined)
  assert.equal(weak.webhookSecretInvalid, true)
  const strong = normalizeConfig({
    botToken: 't', chatId: '1', transport: 'webhook',
    webhookSecret: '0123456789abcdef0123456789abcdef',
  })
  assert.equal(strong.webhookSecret, '0123456789abcdef0123456789abcdef')
  assert.equal(strong.webhookSecretInvalid, false)
})

test('title cache is LRU-bounded (500) and drops entries on session/disposed', async () => {
  const titles = new Map()
  const services = {
    sessionTitle: {
      get: (session) => (titles.has(String(session?.id)) ? { title: titles.get(String(session?.id)) } : undefined),
    },
  }
  const { ctx, emit } = createFakeCtx({ services })
  const client = createFakeClient()
  apply(ctx, { botToken: 't', chatId: '1', allowedChatIds: ['1'] }, { createClient: () => client })

  // Keep the GUI side of the approval race pending: we only care about the
  // title cache side effects of the MAX card (no answer is needed here).
  const never = () => new Promise(() => {})
  const approval = (id) => emit('approval/request', { toolName: 'bash', agent: { session: { id, header: {} } } }, never)

  for (let index = 0; index < 501; index += 1) {
    titles.set(`s${index}`, `title-${index}`)
    approval(`s${index}`)
  }
  // The cards are sent from microtasks; poll instead of guessing one delay.
  for (let attempt = 0; attempt < 200 && client.sent.length < 501; attempt += 1) await tick(10)
  assert.equal(client.sent.length, 501)
  assert.match(client.sent[0].text, /🗂 title-0/)
  assert.match(client.sent[500].text, /🗂 title-500/)

  // The oldest title was evicted: the sessionTitle service no longer knows it,
  // so the card must come out without a title line.
  titles.delete('s0')
  approval('s0')
  await tick(40)
  assert.doesNotMatch(client.sent.at(-1).text, /🗂/)
  assert.match(client.sent.at(-1).text, /Разрешить/)

  // A recently used title is still cached after the service goes silent.
  titles.delete('s500')
  approval('s500')
  await tick(40)
  assert.match(client.sent.at(-1).text, /🗂 title-500/)

  // session/disposed drops that session's entry as well.
  emit('session/disposed', { id: 's500', header: {} })
  approval('s500')
  await tick(40)
  assert.doesNotMatch(client.sent.at(-1).text, /🗂/)
})
