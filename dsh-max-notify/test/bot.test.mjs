import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeConfig } from '../index.js'
import { createBot } from '../lib/bot.mjs'
import { createHealth } from '../lib/health.mjs'
import { createFakeClient } from './helpers/fakes.mjs'

function createMemoryState(initial = {}) {
  const sessions = { ...(initial.sessions ?? {}) }
  const processed = new Set(initial.processed ?? [])
  const messageSessions = { ...(initial.messageSessions ?? {}) }
  return {
    marker: initial.marker,
    sessions,
    messageSessions,
    findSessionByMid(mid) {
      return messageSessions[String(mid)]
    },
    mapMessage(sessionId, mid) {
      messageSessions[String(mid)] = String(sessionId)
    },
    processed,
    hasProcessed(key) {
      return processed.has(String(key))
    },
    markProcessed(key) {
      processed.add(String(key))
    },
    setMarker(value) {
      this.marker = value
    },
    sessionFor(chatId) {
      return sessions[String(chatId)]
    },
    setSession(chatId, sessionId) {
      sessions[String(chatId)] = String(sessionId)
    },
    forgetSession(chatId) {
      delete sessions[String(chatId)]
    },
  }
}

function config(overrides = {}) {
  return normalizeConfig({
    botToken: 'token',
    chatId: '123456789',
    allowedUserIds: ['987654321'],
    greeting: false,
    greetOnStart: false,
    ...overrides,
  })
}

function runtimeStub(overrides = {}) {
  const sessions = [
    { sessionId: 'session-aaaaaaaa', running: true, cwd: '/work/app', updatedAt: 2, title: 'Рабочая' },
    { sessionId: 'session-bbbbbbbb', running: false, cwd: '/work/lib', updatedAt: 1, title: 'Старая' },
  ]
  const calls = { prompts: [], cancels: [], incoming: [] }
  return {
    calls,
    runtime: {
      listSessions: async () => sessions,
      statusInfo: async (sessionId) => ({
        sessionId,
        title: sessionId === 'session-aaaaaaaa' ? 'Рабочая' : 'Старая',
        running: sessionId === 'session-aaaaaaaa',
        agentStatus: sessionId === 'session-aaaaaaaa' ? 'busy' : 'idle',
        model: 'deepseek-flash',
        provider: 'deepseek',
        cwd: '/work/app',
        updatedAt: 2,
      }),
      promptSession: async (sessionId, text) => {
        calls.prompts.push({ sessionId, text })
        return true
      },
      cancelSession: async (sessionId) => {
        calls.cancels.push(sessionId)
        return true
      },
      titleFor: (id) => (String(id) === 'session-aaaaaaaa' ? 'Рабочая' : 'Старая'),
      createSession: async (sessionId, sessionArg) => {
        calls.created = calls.created ?? []
        calls.created.push({ sessionId, sessionArg })
        return { ok: true, sessionId: 'session-created', cwd: '/work/app/max' }
      },
      saveIncoming: async (attachments, sessionId) => {
        calls.incoming.push({ attachments, sessionId })
        return {
          saved: [{ path: '/work/app/max-inbox/2026-10-27-1-report.pdf', name: 'report.pdf', type: 'file', bytes: 42 }],
          errors: [],
          dir: '/work/app/max-inbox',
          promptText: 'Пользователь прислал файлы из MAX:\n• /work/app/max-inbox/report.pdf',
        }
      },
      ...overrides,
    },
  }
}

function makeBot(overrides = {}) {
  const client = createFakeClient()
  const state = createMemoryState(overrides.state)
  const { runtime: baseRuntime, calls } = runtimeStub()
  const runtime = { ...baseRuntime, ...(overrides.runtime ?? {}) }
  const bot = createBot({
    client,
    config: config(overrides.config),
    logger: overrides.logger ?? { info() {}, warn() {}, debug() {} },
    state,
    interactions: overrides.interactions,
    runtime,
    policy: overrides.policy,
    observer: overrides.observer,
    health: overrides.health,
    version: overrides.version,
    outbox: overrides.outbox,
    limiter: overrides.limiter,
    audit: overrides.audit,
  })
  return { bot, client, state, runtime, calls }
}

function messageUpdate({ text, userId = 987654321, chatId = 123456789, isBot = false } = {}) {
  return {
    update_type: 'message_created',
    chat_id: chatId,
    message: {
      sender: { user_id: userId, is_bot: isBot },
      recipient: { chat_id: chatId },
      body: { text, attachments: [], mid: `mid-${text}-${userId}-${chatId}` },
    },
  }
}

test('plain MAX text is injected into the active session and confirmed', async () => {
  const { bot, client, calls } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: 'сделай ревью' }))
  assert.deepEqual(calls.prompts, [{ sessionId: 'session-aaaaaaaa', text: 'сделай ревью' }])
  assert.equal(client.sent.length, 1)
  assert.match(client.sent[0].text, /Отправлено в «Рабочая»/)
})

test('/help is compact, /help all is complete, unknown commands stay short', async () => {
  const { bot, client } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: '/help' }))
  assert.match(client.sent[0].text, /Пульт DSH/)
  assert.match(client.sent[0].text, /\/status/)
  assert.doesNotMatch(client.sent[0].text, /\/diff/)
  assert.ok(client.sent[0].text.length <= 450)
  await bot.handleUpdate(messageUpdate({ text: '/help all' }))
  assert.match(client.sent[1].text, /Все команды/)
  assert.match(client.sent[1].text, /\/diff/)
  await bot.handleUpdate(messageUpdate({ text: '/nope' }))
  assert.match(client.sent[2].text, /Неизвестная команда/)
  assert.ok(client.sent[2].text.length < 160)
})

test('/status shows the active session, model and state', async () => {
  const { bot, client } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: '/status' }))
  assert.match(client.sent[0].text, /Рабочая/)
  assert.match(client.sent[0].text, /deepseek\/deepseek-flash/)
  assert.match(client.sent[0].text, /работает/)
})

test('/sessions lists sessions and /use switches the active one', async () => {
  const { bot, client, state } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: '/sessions' }))
  assert.match(client.sent[0].text, /Сессии/)
  assert.match(client.sent[0].text, /1\) «Рабочая»/)
  assert.match(client.sent[0].text, /2\) «Старая»/)

  await bot.handleUpdate(messageUpdate({ text: '/use 2' }))
  assert.equal(state.sessionFor(123456789), 'session-bbbbbbbb')
  assert.match(client.sent[1].text, /Активная сессия/)

  await bot.handleUpdate(messageUpdate({ text: '/use 9' }))
  assert.match(client.sent[2].text, /Укажи номер/)
})

test('/stop cancels the active session', async () => {
  const { bot, client, calls } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: '/stop' }))
  assert.deepEqual(calls.cancels, ['session-aaaaaaaa'])
  assert.match(client.sent[0].text, /Остановлено/)
})

test('messages from a non-allowlisted user are ignored', async () => {
  const { bot, client, calls } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: 'привет', userId: 111 }))
  assert.equal(calls.prompts.length, 0)
  assert.equal(client.sent.length, 0)
})

test('bot messages are ignored', async () => {
  const { bot, calls } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: 'эхо', isBot: true }))
  assert.equal(calls.prompts.length, 0)
})

test('quick-action callbacks continue and stop a session', async () => {
  const { bot, client, calls } = makeBot()
  await bot.handleUpdate({
    update_type: 'message_callback',
    callback: {
      callback_id: 'cb-cont',
      payload: JSON.stringify({ t: 'qa', a: 'cont', s: 'session-aaaaaaaa' }),
      user: { user_id: 987654321 },
    },
    message: { recipient: { chat_id: 123456789 }, sender: { user_id: 1 } },
  })
  assert.equal(client.answers[0].callbackId, 'cb-cont')
  assert.deepEqual(calls.prompts, [{ sessionId: 'session-aaaaaaaa', text: 'продолжай' }])

  await bot.handleUpdate({
    update_type: 'message_callback',
    callback: {
      callback_id: 'cb-stop',
      payload: JSON.stringify({ t: 'qa', a: 'stop', s: 'session-aaaaaaaa' }),
      user: { user_id: 987654321 },
    },
    message: { recipient: { chat_id: 123456789 } },
  })
  assert.deepEqual(calls.cancels, ['session-aaaaaaaa'])
})

test('callbacks from a non-allowlisted user are rejected', async () => {
  const { bot, client, calls } = makeBot()
  await bot.handleUpdate({
    update_type: 'message_callback',
    callback: { callback_id: 'cb-x', payload: '{}', user: { user_id: 111 } },
    message: { recipient: { chat_id: 123456789 } },
  })
  assert.equal(client.answers[0].body.notification, 'Нет доступа.')
  assert.equal(calls.prompts.length, 0)
})

test('a failing callback handler answers with an error notification and does not throw', async () => {
  const logs = []
  const { bot, client } = makeBot({
    logger: { info() {}, warn: (...args) => logs.push(args), debug() {} },
    interactions: {
      handleCallback: async () => {
        throw new Error('callback failed')
      },
    },
  })
  const callbackUpdate = (callbackId) => ({
    update_type: 'message_callback',
    callback: { callback_id: callbackId, payload: '{"t":"approve"}', user: { user_id: 987654321 } },
    message: { recipient: { chat_id: 123456789 } },
  })

  // The handler throws: the catch path must dismiss the MAX spinner.
  await bot.handleUpdate(callbackUpdate('cb-boom'))
  assert.deepEqual(client.answers, [
    { callbackId: 'cb-boom', body: { notification: 'Ошибка обработки' } },
  ])
  assert.equal(logs.length, 1)
  assert.equal(logs[0][0], 'cannot handle MAX callback: %s')
  assert.equal(logs[0][1], 'callback failed')

  // A failing answerCallback itself must not escape either (best effort).
  client.answerCallback = async () => {
    throw new Error('answer failed')
  }
  await bot.handleUpdate(callbackUpdate('cb-boom-2'))
  assert.equal(client.answers.length, 1)
})

test('pollOnce primes the marker first and then processes new updates', async () => {
  const client = createFakeClient()
  const state = createMemoryState()
  const { runtime } = runtimeStub()
  let updateBatch = []
  client.getUpdates = async (params) => {
    if (params.marker === undefined) return { updates: [], marker: 555 }
    return { updates: updateBatch, marker: 777 }
  }
  const bot = createBot({
    client,
    config: config(),
    logger: { info() {}, warn() {}, debug() {} },
    state,
    runtime,
  })

  const primed = await bot.pollOnce()
  assert.deepEqual(primed, { primed: true, count: 0, handled: 0 })
  assert.equal(state.marker, 555)

  updateBatch = [messageUpdate({ text: 'из поллинга' })]
  const next = await bot.pollOnce()
  assert.deepEqual(next, { primed: false, count: 1, handled: 1 })
  assert.equal(state.marker, 777)
})

test('bot registers exactly the 13 core commands', async () => {
  const { bot, client } = makeBot()
  await bot.registerCommands()
  assert.equal(client.commands.length, 1)
  assert.equal(client.commands[0].length, 13)
  const names = client.commands[0].map((command) => command.name)
  assert.deepEqual(names, ['help', 'status', 'brief', 'stop', 'sessions', 'use', 'new', 'model', 'mode', 'mute', 'budget', 'schedules', 'health'])
})

function fakePolicy(initial = 'all') {
  let mode = initial
  const calls = []
  return {
    calls,
    setMode(next, durationMs) {
      mode = next
      calls.push({ mode: next, durationMs })
      return true
    },
    describe() {
      return `POLICY:${mode}`
    },
  }
}

test('/mode shows and switches the notification mode', async () => {
  const policy = fakePolicy()
  const { bot, client } = makeBot({ policy })
  await bot.handleUpdate(messageUpdate({ text: '/mode' }))
  assert.match(client.sent[0].text, /POLICY:all/)
  await bot.handleUpdate(messageUpdate({ text: '/mode errors' }))
  assert.deepEqual(policy.calls.at(-1), { mode: 'errors', durationMs: undefined })
  assert.match(client.sent[1].text, /POLICY:errors/)
})

test('/mute uses the requested duration and /unmute restores notifications', async () => {
  const policy = fakePolicy()
  const { bot, client } = makeBot({ policy })
  await bot.handleUpdate(messageUpdate({ text: '/mute 30m' }))
  assert.deepEqual(policy.calls.at(-1), { mode: 'mute', durationMs: 30 * 60 * 1000 })
  await bot.handleUpdate(messageUpdate({ text: '/mute' }))
  assert.deepEqual(policy.calls.at(-1), { mode: 'mute', durationMs: 2 * 60 * 60 * 1000 })
  await bot.handleUpdate(messageUpdate({ text: '/unmute' }))
  assert.deepEqual(policy.calls.at(-1), { mode: 'all', durationMs: undefined })
})

test('/digest triggers the observer digest', async () => {
  let calls = 0
  const observer = { sendDigest: async () => { calls += 1 } }
  const { bot, client } = makeBot({ observer })
  await bot.handleUpdate(messageUpdate({ text: '/digest' }))
  assert.equal(calls, 1)
  assert.match(client.sent[0].text, /Дайджест отправлен/)
})

test('incoming MAX attachments are saved and handed to the agent', async () => {
  const { bot, client, calls } = makeBot()
  await bot.handleUpdate({
    update_type: 'message_created',
    chat_id: 123456789,
    message: {
      sender: { user_id: 987654321, is_bot: false },
      recipient: { chat_id: 123456789 },
      body: {
        text: 'посмотри отчёт',
        attachments: [{ type: 'file', filename: 'report.pdf', size: 42, payload: { url: 'https://iu.oneme.ru/f' } }],
      },
    },
  })
  assert.equal(calls.incoming.length, 1)
  assert.equal(calls.incoming[0].sessionId, 'session-aaaaaaaa')
  assert.equal(calls.prompts.length, 1)
  assert.match(calls.prompts[0].text, /посмотри отчёт/)
  assert.match(calls.prompts[0].text, /report\.pdf/)
  assert.match(client.sent[0].text, /Сохранено: 1/)
  assert.match(client.sent[0].text, /Передано агенту/)
})

test('incoming files are refused when receiveFiles is off', async () => {
  const { bot, client, calls } = makeBot({ config: { receiveFiles: false } })
  await bot.handleUpdate({
    update_type: 'message_created',
    chat_id: 123456789,
    message: {
      sender: { user_id: 987654321, is_bot: false },
      recipient: { chat_id: 123456789 },
      body: { attachments: [{ type: 'file', filename: 'a.pdf', payload: { url: 'https://x' } }] },
    },
  })
  assert.equal(calls.incoming.length, 0)
  assert.match(client.sent[0].text, /Приём файлов отключён/)
})

test('/new creates a session in the active folder and makes it active', async () => {
  const { bot, client, state, calls } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: '/new' }))
  assert.deepEqual(calls.created, [{ sessionId: 'session-aaaaaaaa', sessionArg: undefined }])
  assert.equal(state.sessionFor(123456789), 'session-created')
  assert.match(client.sent[0].text, /Сессия создана/)
  assert.match(client.sent[0].text, /\/work\/app\/max/)
})

test('/new max creates a session in a subfolder', async () => {
  const { bot, calls } = makeBot()
  await bot.handleUpdate(messageUpdate({ text: '/new max' }))
  assert.deepEqual(calls.created, [{ sessionId: 'session-aaaaaaaa', sessionArg: 'max' }])
})

test('/sessions includes the active blank session', async () => {
  const { bot, client, state } = makeBot()
  state.setSession(123456789, 'session-blank')
  await bot.handleUpdate(messageUpdate({ text: '/sessions' }))
  assert.match(client.sent[0].text, /Сессии/)
  assert.match(client.sent[0].text, /▶️ 1\)/)
})


test('a redelivered batch does not duplicate prompts (update dedupe)', async () => {
  const client = createFakeClient()
  const state = createMemoryState()
  const { runtime, calls } = runtimeStub()
  const update = messageUpdate({ text: 'только один раз' })
  client.getUpdates = async (params) =>
    params.marker === undefined ? { updates: [], marker: 10 } : { updates: [update], marker: 11 }
  const bot = createBot({ client, config: config(), logger: { info() {}, warn() {}, debug() {} }, state, runtime })

  await bot.pollOnce()
  await bot.pollOnce()
  await bot.pollOnce()
  assert.deepEqual(calls.prompts, [{ sessionId: 'session-aaaaaaaa', text: 'только один раз' }])
})

test('a failed handler does not abort the batch and is retried on redelivery', async () => {
  const client = createFakeClient()
  const state = createMemoryState()
  let failures = 1
  const { runtime, calls } = runtimeStub()
  const originalPrompt = runtime.promptSession
  runtime.promptSession = async (sessionId, text) => {
    if (text === 'первый' && failures > 0) {
      failures -= 1
      throw new Error('prompt failed')
    }
    return originalPrompt(sessionId, text)
  }
  const updates = [messageUpdate({ text: 'первый' }), messageUpdate({ text: 'второй' })]
  client.getUpdates = async (params) =>
    params.marker === undefined ? { updates: [], marker: 20 } : { updates, marker: 21 }
  const bot = createBot({ client, config: config(), logger: { info() {}, warn() {}, debug() {} }, state, runtime })

  await bot.pollOnce()
  // A poison update must not abort the rest of the batch (previously the whole
  // batch was retried forever and the marker never advanced).
  const first = await bot.pollOnce()
  assert.deepEqual(first, { primed: false, count: 2, handled: 1 })
  assert.equal(state.marker, 21)
  assert.deepEqual(calls.prompts.map((entry) => entry.text), ['второй'])

  // Redelivery: the failed update is retried, the successful one stays deduped.
  const retry = await bot.pollOnce()
  assert.equal(retry.handled, 1)
  assert.equal(state.marker, 21)
  assert.deepEqual(calls.prompts.map((entry) => entry.text), ['второй', 'первый'])
})

test('a poison update that throws twice succeeds on the third attempt', async () => {
  const client = createFakeClient()
  const state = createMemoryState()
  const logs = []
  const logger = { info() {}, warn: (...args) => logs.push(args), debug() {} }
  const { runtime, calls } = runtimeStub()
  let failures = 2
  const originalPrompt = runtime.promptSession
  runtime.promptSession = async (sessionId, text) => {
    if (text === 'яд' && failures > 0) {
      failures -= 1
      throw new Error('poison update')
    }
    return originalPrompt(sessionId, text)
  }
  const poison = messageUpdate({ text: 'яд' })
  const healthy = messageUpdate({ text: 'здоровый' })
  client.getUpdates = async (params) =>
    params.marker === undefined ? { updates: [], marker: 30 } : { updates: [poison, healthy], marker: 31 }
  const bot = createBot({ client, config: config(), logger, state, runtime })

  await bot.pollOnce()
  // Attempt 1: poison fails, the healthy update is still processed.
  const first = await bot.pollOnce()
  assert.deepEqual(first, { primed: false, count: 2, handled: 1 })
  assert.equal(state.marker, 31)
  assert.deepEqual(calls.prompts.map((entry) => entry.text), ['здоровый'])

  // Attempt 2: poison fails again, the batch is not aborted and the marker moves.
  const second = await bot.pollOnce()
  assert.deepEqual(second, { primed: false, count: 2, handled: 0 })
  assert.equal(state.marker, 31)
  assert.deepEqual(calls.prompts.map((entry) => entry.text), ['здоровый'])

  // Attempt 3: the update recovers and is processed exactly once.
  const third = await bot.pollOnce()
  assert.deepEqual(third, { primed: false, count: 2, handled: 1 })
  assert.equal(state.marker, 31)
  assert.deepEqual(calls.prompts.map((entry) => entry.text), ['здоровый', 'яд'])

  // Two retry warnings with the update type/chat and no "skipping" line.
  const retryWarns = logs.filter((entry) => /cannot handle MAX update/.test(String(entry[0])))
  assert.equal(retryWarns.length, 2)
  assert.deepEqual(retryWarns[0].slice(1), ['message_created', 123456789, 1, 3, 'poison update'])
  assert.deepEqual(retryWarns[1].slice(1), ['message_created', 123456789, 2, 3, 'poison update'])
  assert.equal(logs.filter((entry) => /skipping MAX update/.test(String(entry[0]))).length, 0)
})

test('a permanently failing update is skipped after three failures and does not block others', async () => {
  const client = createFakeClient()
  const state = createMemoryState()
  const warnLogs = []
  const debugLogs = []
  const logger = { info() {}, warn: (...args) => warnLogs.push(args), debug: (...args) => debugLogs.push(args) }
  const { runtime, calls } = runtimeStub()
  const originalPrompt = runtime.promptSession
  runtime.promptSession = async (sessionId, text) => {
    if (text === 'яд') throw new Error('permanent poison')
    return originalPrompt(sessionId, text)
  }
  const poison = messageUpdate({ text: 'яд' })
  const healthy = messageUpdate({ text: 'здоровый' })
  let nextMarker = 40
  client.getUpdates = async (params) => {
    if (params.marker === undefined) return { updates: [], marker: nextMarker++ }
    return { updates: [poison, healthy], marker: nextMarker++ }
  }
  const bot = createBot({ client, config: config(), logger, state, runtime })

  await bot.pollOnce()
  // Failures 1 and 2: the poison update is retried, the healthy one is not duplicated.
  assert.deepEqual(await bot.pollOnce(), { primed: false, count: 2, handled: 1 })
  assert.equal(state.marker, 41)
  assert.deepEqual(await bot.pollOnce(), { primed: false, count: 2, handled: 0 })
  assert.equal(state.marker, 42)
  // Failure 3: the update is given up; the marker still advances.
  assert.deepEqual(await bot.pollOnce(), { primed: false, count: 2, handled: 0 })
  assert.equal(state.marker, 43)
  assert.deepEqual(calls.prompts.map((entry) => entry.text), ['здоровый'])

  // A redelivery after the give-up is skipped without another handler call and
  // the batch still advances the marker.
  assert.deepEqual(await bot.pollOnce(), { primed: false, count: 2, handled: 0 })
  assert.equal(state.marker, 44)
  assert.deepEqual(calls.prompts.map((entry) => entry.text), ['здоровый'])

  // Two retry warnings, one give-up warning, then only debug skips.
  assert.equal(warnLogs.length, 3)
  assert.deepEqual(warnLogs[0].slice(1), ['message_created', 123456789, 1, 3, 'permanent poison'])
  assert.deepEqual(warnLogs[1].slice(1), ['message_created', 123456789, 2, 3, 'permanent poison'])
  assert.deepEqual(warnLogs[2].slice(1), ['message_created', 123456789, 3, 'permanent poison'])
  assert.equal(debugLogs.filter((entry) => /still failing, skipped/.test(String(entry[0]))).length, 1)
})

function adminPermissionsUpdate({ chatId = 555, timestamp = 1_700_000_000_000, permissions, ...rest } = {}) {
  return {
    update_type: 'bot_admin_permissions_changed',
    timestamp,
    chat_id: chatId,
    user_id: 111,
    bot_id: 222,
    is_channel: true,
    is_admin: false,
    ...(permissions === undefined ? { permissions: ['read_all_messages', 'write'] } : { permissions }),
    ...rest,
  }
}

test('bot_admin_permissions_changed logs a warn with the chat id and permissions summary', async () => {
  const logs = []
  const patches = []
  const logger = {
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
    debug: (...args) => logs.push(['debug', ...args]),
  }
  const { bot, client } = makeBot({ logger, runtime: { healthUpdate: (patch) => patches.push(patch) } })

  await bot.handleUpdate({ ...adminPermissionsUpdate(), permissions: ['read_all_messages', 'delete'] })

  assert.equal(logs.length, 1)
  assert.equal(logs[0][0], 'warn')
  assert.equal(logs[0][1], 'bot admin permissions changed in MAX chat %s: %s')
  assert.equal(logs[0][2], 555)
  assert.equal(logs[0][3], '["read_all_messages","delete"]')
  // The event must not produce any user-facing message.
  assert.equal(client.sent.length, 0)
})

test('admin permissions health hook receives the timestamped event summary', async () => {
  const patches = []
  const { runtime } = runtimeStub()
  const bot = createBot({
    client: createFakeClient(),
    config: config(),
    logger: { info() {}, warn() {}, debug() {} },
    state: createMemoryState(),
    runtime: { ...runtime, healthUpdate: (patch) => patches.push(patch) },
  })
  const before = Date.now()
  await bot.handleUpdate(adminPermissionsUpdate({ permissions: ['write'] }))
  assert.equal(patches.length, 1)
  assert.ok(patches[0].lastAdminPermissionsAt >= before)
  assert.ok(patches[0].lastAdminPermissionsAt <= Date.now())
  assert.equal(patches[0].lastAdminPermissionsEvent, '["write"]')
})

test('admin permissions event is a no-op without a health hook', async () => {
  // The default runtime stub has no healthUpdate bridge: optional call, no throw.
  const { bot } = makeBot()
  await bot.handleUpdate(adminPermissionsUpdate())
})

test('the real health module records the admin permissions event', async () => {
  const health = createHealth({ version: 'test' })
  const { runtime } = runtimeStub()
  const bot = createBot({
    client: createFakeClient(),
    config: config(),
    logger: { info() {}, warn() {}, debug() {} },
    state: createMemoryState(),
    health,
    runtime: { ...runtime, healthUpdate: (patch) => health.update(patch) },
  })
  await bot.handleUpdate(adminPermissionsUpdate({ permissions: ['pin_message'] }))
  const snapshot = health.snapshot()
  assert.ok(snapshot.lastAdminPermissionsAt > 0)
  assert.equal(snapshot.lastAdminPermissionsEvent, '["pin_message"]')
})

test('admin permissions summary falls back to update.admin_permissions', async () => {
  const logs = []
  const logger = { info() {}, warn: (...args) => logs.push(args), debug() {} }
  const { bot } = makeBot({ logger })
  await bot.handleUpdate({
    update_type: 'bot_admin_permissions_changed',
    timestamp: 42,
    chat_id: 777,
    admin_permissions: { read_all_messages: true, edit: false },
  })
  assert.equal(logs[0][1], 777)
  assert.match(logs[0][2], /read_all_messages/)
  assert.ok(logs[0][2].length <= 200)
})

test('a malformed admin permissions payload never throws (handler or dedupe key)', async () => {
  const logs = []
  const logger = { info() {}, warn: (...args) => logs.push(args), debug() {} }
  const { bot } = makeBot({
    logger,
    runtime: {
      // A broken health bridge must not break update processing either.
      healthUpdate: () => {
        throw new Error('health bridge down')
      },
    },
  })

  const circular = { read_all_messages: true }
  circular.self = circular
  await bot.handleUpdate({ update_type: 'bot_admin_permissions_changed', timestamp: 1, chat_id: 42, permissions: circular })
  assert.equal(logs[0][1], 42)
  assert.equal(logs[0][2], 'unserializable')

  // BigInt cannot be JSON.stringify'd; the summary degrades instead of throwing.
  await bot.handleUpdate({ update_type: 'bot_admin_permissions_changed', timestamp: 2, chat_id: 42, permissions: 1n })
  assert.equal(logs[1][2], 'unserializable')

  // Huge permission lists are truncated to a compact log line.
  const many = Array.from({ length: 100 }, (_, index) => `permission_${index}`)
  await bot.handleUpdate({ update_type: 'bot_admin_permissions_changed', timestamp: 3, chat_id: 42, permissions: many })
  assert.ok(logs[2][2].length <= 200)
  assert.match(logs[2][2], /permission_0/)

  // Dedupe key computation is equally defensive and deterministic for such payloads.
  const broken = { update_type: 'bot_admin_permissions_changed', chat_id: 42, permissions: circular }
  assert.equal(bot.updateKey(broken), bot.updateKey({ ...broken }))
  assert.match(bot.updateKey(broken), /^admin-perms:42:[0-9a-f]{8}$/)
})

test('updateKey is stable and timestamp-scoped for admin permission events', () => {
  const { bot } = makeBot()
  const event = adminPermissionsUpdate({ chatId: 777, timestamp: 1000 })
  assert.equal(bot.updateKey(event), 'admin-perms:777:1000')
  assert.equal(bot.updateKey({ ...event }), 'admin-perms:777:1000')
  assert.equal(bot.updateKey({ ...event, timestamp: 1001 }), 'admin-perms:777:1001')
  assert.equal(bot.updateKey({ ...event, chat_id: 888 }), 'admin-perms:888:1000')
})

test('admin permission events without timestamp get deterministic, payload-scoped keys', () => {
  const { bot } = makeBot()
  const event = {
    update_type: 'bot_admin_permissions_changed',
    chat_id: 9,
    permissions: ['write'],
  }
  const first = bot.updateKey(event)
  const redelivery = bot.updateKey({ ...event, permissions: ['write'] })
  const changed = bot.updateKey({ ...event, permissions: ['write', 'pin_message'] })
  assert.match(first, /^admin-perms:9:[0-9a-f]{8}$/)
  assert.equal(first, redelivery)
  assert.notEqual(first, changed)
  assert.match(changed, /^admin-perms:9:[0-9a-f]{8}$/)
})

test('a redelivered admin permission event is deduped before logging twice', async () => {
  const logs = []
  const patches = []
  const logger = { info() {}, warn: (...args) => logs.push(args), debug() {} }
  const { bot } = makeBot({ logger, runtime: { healthUpdate: (patch) => patches.push(patch) } })
  const event = adminPermissionsUpdate({ timestamp: 5000, permissions: [] })
  assert.equal(await bot.applyUpdate(event), true)
  assert.equal(await bot.applyUpdate({ ...event }), false)
  assert.equal(logs.length, 1)
  assert.equal(patches.length, 1)
})

test('long polling does not request the webhook-only admin permission event', async () => {
  const client = createFakeClient()
  const requestedTypes = []
  client.getUpdates = async (params) => {
    requestedTypes.push(params.types)
    return { updates: [], marker: 1 }
  }
  const { runtime } = runtimeStub()
  const bot = createBot({
    client,
    config: config(),
    logger: { info() {}, warn() {}, debug() {} },
    state: createMemoryState(),
    runtime,
  })
  await bot.pollOnce()
  assert.equal(requestedTypes.length, 1)
  assert.doesNotMatch(requestedTypes[0], /bot_admin_permissions_changed/)
})

test('bot_added and bot_removed keep their log behavior without update.user', async () => {
  const logs = []
  const logger = {
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
    debug() {},
  }
  const { bot, client } = makeBot({ logger })
  await bot.handleUpdate({ update_type: 'bot_added', timestamp: 1, chat_id: 321 })
  await bot.handleUpdate({ update_type: 'bot_removed', timestamp: 2, chat_id: 321 })
  assert.deepEqual(logs, [
    ['info', 'bot added to MAX chat %s', 321],
    ['warn', 'bot removed from MAX chat %s', 321],
  ])
  assert.equal(client.sent.length, 0)
})

test('polling bot_added/bot_removed without user advances the marker and dedupes replays', async () => {
  const logs = []
  const logger = {
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
    debug() {},
  }
  const updates = [
    { update_type: 'bot_added', timestamp: 10, chat_id: 321 },
    { update_type: 'bot_removed', timestamp: 11, chat_id: 321 },
  ]
  const client = createFakeClient()
  client.getUpdates = async (params) =>
    params.marker === undefined ? { updates: [], marker: 5 } : { updates, marker: 12 }
  const state = createMemoryState()
  const { runtime } = runtimeStub()
  const bot = createBot({ client, config: config(), logger, state, runtime })

  await bot.pollOnce()
  const first = await bot.pollOnce()
  assert.deepEqual(first, { primed: false, count: 2, handled: 2 })
  assert.equal(state.marker, 12)
  assert.deepEqual(logs, [
    ['info', 'bot added to MAX chat %s', 321],
    ['warn', 'bot removed from MAX chat %s', 321],
  ])

  // At-least-once redelivery of the same payload must not duplicate the logs.
  const replay = await bot.pollOnce()
  assert.equal(replay.handled, 0)
  assert.equal(logs.length, 2)
})

test('/health, /version and /ping answer with runtime data', async () => {
  const health = {
    snapshot: () => ({
      uptimeMs: 65_000,
      lastPollAt: Date.now() - 5_000,
      lastUpdateAt: Date.now() - 1_000,
      pollStopped: false,
    }),
  }
  const outbox = { snapshot: () => ({ pending: 2, sent: 10, failed: 1 }) }
  const limiter = { snapshot: () => ({ queueDepth: 0, waits: 3 }) }
  const { bot, client } = makeBot({ health, outbox, limiter, version: '0.6.0' })
  await bot.handleUpdate(messageUpdate({ text: '/health' }))
  assert.match(client.sent[0].text, /dsh-max-notify.*0\.6\.0/s)
  assert.match(client.sent[0].text, /outbox: 2/)
  await bot.handleUpdate(messageUpdate({ text: '/version' }))
  assert.match(client.sent[1].text, /v0\.6\.0/)
  await bot.handleUpdate(messageUpdate({ text: '/ping' }))
  assert.match(client.sent[2].text, /pong/)
})

test('a successful poll clears a stale pollStopped marker and keeps lifetime failures', async () => {
  const health = createHealth({ version: 'test' })
  const client = createFakeClient()
  const state = createMemoryState()
  const { runtime } = runtimeStub()
  client.getUpdates = async (params) =>
    params.marker === undefined ? { updates: [], marker: 5 } : { updates: [], marker: 6 }
  const bot = createBot({
    client,
    config: config(),
    logger: { info() {}, warn() {}, debug() {} },
    state,
    health,
    runtime: {
      ...runtime,
      healthUpdate: (patch) => health.update(patch),
      healthFail: (error, options) => health.fail(error, options),
    },
  })

  // A terminal-looking failure (e.g. an expired token) marks polling stopped.
  health.fail(new Error('unauthorized'), { stopped: true, reason: 'unauthorized (401)' })
  assert.equal(health.snapshot().pollStopped, true)

  // Priming the marker already proves MAX answers: stopped state must clear.
  assert.deepEqual(await bot.pollOnce(), { primed: true, count: 0, handled: 0 })
  let snapshot = health.snapshot()
  assert.equal(snapshot.pollStopped, false)
  assert.equal(snapshot.pollStoppedReason, undefined)
  assert.equal(snapshot.pollFailures, 0)
  assert.equal(snapshot.pollFailuresTotal, 1)
  assert.ok(snapshot.lastPollAt > 0)

  // A transient failure during a working poller is cleared by the next poll.
  health.fail(new Error('timeout'))
  assert.equal(health.snapshot().pollFailures, 1)
  assert.equal(health.snapshot().pollStopped, false)
  await bot.pollOnce()
  snapshot = health.snapshot()
  assert.equal(snapshot.pollFailures, 0)
  assert.equal(snapshot.pollFailuresTotal, 2)

  // The /health card must not claim "stopped" while polling works.
  await bot.handleUpdate(messageUpdate({ text: '/health' }))
  const card = client.sent.at(-1).text
  assert.match(card, /polling: работает/)
  assert.doesNotMatch(card, /остановлен/)
  assert.match(card, /последняя ошибка/)
})

test('per-chat caches are LRU-bounded', async () => {
  const { bot, client } = makeBot()
  assert.deepEqual(bot.cacheSizes, {
    sessions: 0,
    models: 0,
    workspaces: 0,
    approvals: 0,
    schedules: 0,
    scheduleCancels: 0,
    scheduleModes: 0,
    incomingBuckets: 0,
    incomingWarnedAt: 0,
  })

  // 501 distinct chats: the session-choice and flood-bucket caches both hit the
  // 500-entry cap instead of growing without a bound.
  for (let index = 0; index < 501; index += 1) {
    await bot.handleUpdate(messageUpdate({ text: '/use 1', chatId: 10_000 + index }))
  }
  assert.equal(client.sent.length, 501)
  const sizes = bot.cacheSizes
  assert.equal(sizes.sessions, 500)
  assert.equal(sizes.incomingBuckets, 500)
})

test('incoming flood protection answers once per warning window', async () => {
  const { bot, client, calls } = makeBot({ config: { incomingPerMinute: 1, incomingBurst: 1 } })
  await bot.handleUpdate(messageUpdate({ text: 'раз' }))
  await bot.handleUpdate(messageUpdate({ text: 'два' }))
  await bot.handleUpdate(messageUpdate({ text: 'три' }))
  assert.equal(calls.prompts.length, 1)
  const warnings = client.sent.filter((item) => /Слишком часто/.test(item.text))
  assert.equal(warnings.length, 1)
})

function v07Runtime(extra = {}) {
  const calls = { prompts: [], models: [], selected: [], renamed: [], forked: [], commands: [], plans: [], searches: [], archived: [], pinned: [] }
  const runtime = {
    ...runtimeStub().runtime,
    promptSession: async (sessionId, text) => {
      calls.prompts.push({ sessionId, text })
      return true
    },
    listModels: async () => ({
      items: [
        { provider: 'deepseek', model: 'deepseek-flash', name: 'Flash' },
        { provider: 'deepseek', model: 'deepseek-pro', name: 'Pro' },
      ],
      failures: [],
    }),
    currentModel: async () => ({ provider: 'deepseek', model: 'deepseek-flash' }),
    selectModel: async (sessionId, selection) => {
      calls.selected.push({ sessionId, ...selection })
      return { ok: true, selection }
    },
    renameSession: async (sessionId, title) => {
      calls.renamed.push({ sessionId, title })
      return { ok: true, title }
    },
    forkSession: async (sessionId) => {
      calls.forked.push(sessionId)
      return { ok: true, sessionId: 'session-forked' }
    },
    runCommand: async (sessionId, line) => {
      calls.commands.push({ sessionId, line })
      return { ok: true, text: 'Сжато 12 элементов, сохранено ~2k токенов.' }
    },
    setPlanMode: async (sessionId, active) => {
      calls.plans.push({ sessionId, active })
      return { ok: true, state: 'committed', active, pending: false }
    },
    planState: async () => ({ ok: true, active: true, pending: false }),
    searchSessions: async (query) => {
      calls.searches.push(query)
      return { ok: true, items: [{ sessionId: 'session-search', snippet: 'нашлось вот это', title: 'Найденная' }] }
    },
    archiveSession: async (sessionId) => {
      calls.archived.push(sessionId)
      return { ok: true }
    },
    pinSession: async (sessionId, pinned) => {
      calls.pinned.push({ sessionId, pinned })
      return { ok: true }
    },
    listWorkspaces: async () => [
      { id: 'w1', path: '/work/app', title: 'app' },
      { id: 'w2', path: '/work/lib', title: 'lib' },
    ],
    createWorkspace: async (path) => ({ ok: true, path, title: path.split('/').pop() }),
    // Single store owned by the runtime: the bot reads it lazily, never copies.
    setPreferredWorkspace: (path) => {
      calls.preferredWorkspace = path
      calls.pinned.push({ preferred: path })
    },
    getPreferredWorkspace: () => calls.preferredWorkspace,
    getApprovalPolicy: async () => ({ ok: true, policy: 'ask', override: false }),
    setApprovalPolicy: async (sessionId, policy) => {
      calls.selected.push({ policySet: policy })
      return { ok: true, policy }
    },
    ...extra,
  }
  return { runtime, calls }
}

test('/model lists models and switches by number', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot, client } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/model' }))
  assert.match(client.sent[0].text, /Модели/)
  assert.match(client.sent[0].text, /deepseek\/deepseek-flash/)
  await bot.handleUpdate(messageUpdate({ text: '/model 2' }))
  assert.deepEqual(calls.selected, [{ sessionId: 'session-aaaaaaaa', provider: 'deepseek', model: 'deepseek-pro' }])
  assert.match(client.sent[1].text, /deepseek\/deepseek-pro/)
})

test('/rename, /fork and /compact drive the session', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot, client, state } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/rename Новое имя' }))
  assert.deepEqual(calls.renamed, [{ sessionId: 'session-aaaaaaaa', title: 'Новое имя' }])
  assert.match(client.sent[0].text, /Новое имя/)

  await bot.handleUpdate(messageUpdate({ text: '/fork' }))
  assert.deepEqual(calls.forked, ['session-aaaaaaaa'])
  assert.equal(state.sessionFor(123456789), 'session-forked')

  await bot.handleUpdate(messageUpdate({ text: '/compact' }))
  assert.deepEqual(calls.commands, [{ sessionId: 'session-forked', line: '/compact' }])
  assert.match(client.sent[2].text, /Сжато/)
})

test('/plan toggles plan mode and shows status', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot, client } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/plan' }))
  assert.deepEqual(calls.plans, [{ sessionId: 'session-aaaaaaaa', active: true }])
  assert.match(client.sent[0].text, /включён/)
  await bot.handleUpdate(messageUpdate({ text: '/plan off' }))
  assert.deepEqual(calls.plans.at(-1), { sessionId: 'session-aaaaaaaa', active: false })
  await bot.handleUpdate(messageUpdate({ text: '/plan status' }))
  assert.match(client.sent[2].text, /Режим плана/)
})

test('/search stores results for /use and /use switches to a found session', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot, client, state } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/search нашлось' }))
  assert.deepEqual(calls.searches, ['нашлось'])
  assert.match(client.sent[0].text, /Поиск/)
  await bot.handleUpdate(messageUpdate({ text: '/use 1' }))
  assert.equal(state.sessionFor(123456789), 'session-search')
})

test('/archive archives the active session and switches to the next one', async () => {
  const sessions = [
    { sessionId: 'session-aaaaaaaa', running: false, cwd: '/work/app', updatedAt: 2, title: 'Первая' },
    { sessionId: 'session-bbbbbbbb', running: false, cwd: '/work/lib', updatedAt: 1, title: 'Вторая' },
  ]
  const removed = []
  const { runtime } = v07Runtime({
    listSessions: async () => sessions.filter((item) => !removed.includes(item.sessionId)),
    archiveSession: async (sessionId) => {
      removed.push(sessionId)
      return { ok: true }
    },
  })
  const { bot, client, state } = makeBot({ runtime })
  state.setSession(123456789, 'session-aaaaaaaa')
  await bot.handleUpdate(messageUpdate({ text: '/archive' }))
  assert.deepEqual(removed, ['session-aaaaaaaa'])
  assert.equal(state.sessionFor(123456789), 'session-bbbbbbbb')
  assert.match(client.sent[0].text, /в архиве/)
})

test('/pin and /unpin call the registry', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/pin' }))
  await bot.handleUpdate(messageUpdate({ text: '/unpin' }))
  assert.deepEqual(calls.pinned, [
    { sessionId: 'session-aaaaaaaa', pinned: true },
    { sessionId: 'session-aaaaaaaa', pinned: false },
  ])
})

test('/workspace lists folders, selects one and adds a new one', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot, client } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/workspace' }))
  assert.match(client.sent[0].text, /Рабочие папки/)
  assert.doesNotMatch(client.sent[0].text, /▶️/)
  await bot.handleUpdate(messageUpdate({ text: '/workspace 2' }))
  assert.deepEqual(calls.pinned.at(-1), { preferred: '/work/lib' })
  assert.match(client.sent[1].text, /\/work\/lib/)
  // The active marker comes from the runtime getter, not from a bot-local copy.
  await bot.handleUpdate(messageUpdate({ text: '/workspace list' }))
  const libLine = client.sent[2].text.split('\n').find((line) => line.includes('/work/lib'))
  const appLine = client.sent[2].text.split('\n').find((line) => line.includes('/work/app'))
  assert.match(libLine, / ▶️$/)
  assert.doesNotMatch(appLine, /▶️/)
  await bot.handleUpdate(messageUpdate({ text: '/workspace add /work/new' }))
  assert.match(client.sent[3].text, /\/work\/new/)
})

test('/workspace reads the runtime getter on every render and tolerates a throwing getter', async () => {
  // A runtime that ignores the setter proves the list reflects the getter only.
  const ignoring = v07Runtime()
  ignoring.runtime.getPreferredWorkspace = () => undefined
  ignoring.runtime.setPreferredWorkspace = () => {}
  const first = makeBot({ runtime: ignoring.runtime })
  await first.bot.handleUpdate(messageUpdate({ text: '/workspace 2' }))
  assert.match(first.client.sent[0].text, /\/work\/lib/)
  await first.bot.handleUpdate(messageUpdate({ text: '/workspace' }))
  assert.doesNotMatch(first.client.sent[1].text, /▶️/)

  // A throwing getter must not break `/workspace`.
  const broken = v07Runtime()
  broken.runtime.getPreferredWorkspace = () => {
    throw new Error('boom')
  }
  const second = makeBot({ runtime: broken.runtime })
  await second.bot.handleUpdate(messageUpdate({ text: '/workspace' }))
  assert.match(second.client.sent[0].text, /Рабочие папки/)

  // The marker follows the runtime value between renders.
  const dynamic = v07Runtime()
  let path = '/work/app'
  dynamic.runtime.getPreferredWorkspace = () => path
  const third = makeBot({ runtime: dynamic.runtime })
  await third.bot.handleUpdate(messageUpdate({ text: '/workspace' }))
  assert.match(third.client.sent[0].text, /\/work\/app` ▶️/)
  path = '/work/lib'
  await third.bot.handleUpdate(messageUpdate({ text: '/workspace' }))
  assert.match(third.client.sent[1].text, /\/work\/lib` ▶️/)
})

test('/workspace works with a partial runtime fake without workspace getter/setter', async () => {
  const { runtime } = v07Runtime()
  delete runtime.getPreferredWorkspace
  delete runtime.setPreferredWorkspace
  delete runtime.createWorkspace
  const { bot, client } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/workspace' }))
  assert.match(client.sent[0].text, /Рабочие папки/)
  assert.doesNotMatch(client.sent[0].text, /▶️/)
  await bot.handleUpdate(messageUpdate({ text: '/workspace 1' }))
  assert.match(client.sent[1].text, /\/work\/app/)
  await bot.handleUpdate(messageUpdate({ text: '/workspace' }))
  assert.match(client.sent[2].text, /Рабочие папки/)
})

test('a failed command-menu registration stays at debug (non-critical capability)', async () => {
  const logs = []
  const logger = {
    info: (...args) => logs.push(['info', ...args]),
    warn: (...args) => logs.push(['warn', ...args]),
    debug: (...args) => logs.push(['debug', ...args]),
  }
  const { bot, client } = makeBot({ logger })
  client.setCommands = async () => {
    throw new Error('setCommands is not supported')
  }
  await bot.registerCommands()
  assert.deepEqual(logs.map(([level]) => level), ['debug'])
  assert.match(String(logs[0][1]), /cannot register MAX bot commands/)
  assert.equal(client.commands.length, 0)
})

test('/approve requires a confirmation before changing the policy', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot, client } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/approve' }))
  assert.match(client.sent[0].text, /Политика подтверждений/)
  await bot.handleUpdate(messageUpdate({ text: '/approve never' }))
  assert.match(client.sent[1].text, /Подтверди/)
  assert.equal(calls.selected.length, 0)
  await bot.handleUpdate(messageUpdate({ text: '/approve never confirm' }))
  assert.deepEqual(calls.selected, [{ policySet: 'never' }])
  assert.match(client.sent[2].text, /never/)
})

test('preset buttons prompt the session with the configured text', async () => {
  const { runtime, calls } = v07Runtime()
  const { bot, client } = makeBot({
    runtime,
    config: { buttonsPresets: [{ label: 'Ещё вариант', prompt: 'дай ещё вариант' }] },
  })
  await bot.handleUpdate({
    update_type: 'message_callback',
    callback: {
      callback_id: 'cb-preset',
      payload: JSON.stringify({ t: 'qa', a: 'preset', s: 'session-aaaaaaaa', i: 0 }),
      user: { user_id: 987654321 },
    },
    message: { recipient: { chat_id: 123456789 } },
  })
  assert.deepEqual(calls.prompts, [{ sessionId: 'session-aaaaaaaa', text: 'дай ещё вариант' }])
  assert.equal(client.answers.at(-1).body.notification, '📨 Ещё вариант')
})

test('/budget shows budget and spend, /status includes the cost line', async () => {
  const snapshot = {
    available: true,
    currency: { code: 'CNY', symbol: '¥', decimals: 2 },
    today: { date: '2026-11-09', amount: 5 },
    month: { start: '2026-11-01', amount: 15 },
    total: { amount: 15 },
    budget: {
      enabled: true,
      amount: 100,
      spent: 15,
      remaining: 85,
      percent: 15,
      period: 'month',
      periodKey: '2026-11',
      start: '2026-11-01',
      end: '2026-11-09',
    },
  }
  const { bot, client } = makeBot({
    runtime: {
      budgetStatus: async () => ({ available: true, ...snapshot }),
      costSnapshot: async () => snapshot,
      costForSession: async () => 5,
    },
  })
  await bot.handleUpdate(messageUpdate({ text: '/budget' }))
  assert.match(client.sent[0].text, /Бюджет/)
  assert.match(client.sent[0].text, /¥15\.00 из ¥100\.00/)
  await bot.handleUpdate(messageUpdate({ text: '/status' }))
  assert.match(client.sent[1].text, /Сегодня ¥5\.00/)
  assert.match(client.sent[1].text, /сессия ¥5\.00/)
})

test('a MAX reply is routed to the session that produced the quoted message', async () => {
  const { bot, calls, state } = makeBot({
    state: { messageSessions: { 'quoted-mid': 'session-bbbbbbbb' } },
  })
  await bot.handleUpdate({
    update_type: 'message_created',
    chat_id: 123456789,
    message: {
      sender: { user_id: 987654321 },
      recipient: { chat_id: 123456789 },
      link: { type: 'reply', mid: 'quoted-mid' },
      body: { text: 'продолжай эту ветку', mid: 'reply-mid', attachments: [] },
    },
  })
  assert.equal(state.sessionFor(123456789), 'session-bbbbbbbb')
  assert.deepEqual(calls.prompts, [{ sessionId: 'session-bbbbbbbb', text: 'продолжай эту ветку' }])
})

test('a forwarded MAX message is unwrapped and passed to the agent', async () => {
  const { bot, calls } = makeBot()
  await bot.handleUpdate({
    update_type: 'message_created',
    chat_id: 123456789,
    message: {
      sender: { user_id: 987654321 },
      recipient: { chat_id: 123456789 },
      link: {
        type: 'forward',
        message: {
          body: { text: 'текст пересланного', attachments: [] },
        },
      },
      body: { text: '', mid: 'forward-mid', attachments: [] },
    },
  })
  assert.equal(calls.prompts.length, 1)
  assert.match(calls.prompts[0].text, /текст пересланного/)
})

test('/schedules lists tasks and pauses/resumes/cancels with confirmation', async () => {
  const schedule = {
    items: [
      { id: 'job-1', kind: 'daily', title: 'Деплой', prompt: 'задеплой', scheduledAt: '2026-11-10T06:00:00Z', status: 'active', target: { kind: 'session' }, updatedAt: '2026-11-09T00:00:00Z' },
      { id: 'job-2', kind: 'after', title: 'Напомнить', prompt: 'напомни', scheduledAt: '2026-11-09T12:00:00Z', status: 'active', target: { kind: 'new' }, updatedAt: '2026-11-09T01:00:00Z' },
    ],
    total: 2,
  }
  const edits = []
  const runtime = {
    scheduleService: () => ({
      async list() {
        return schedule
      },
      async edit(request) {
        edits.push(request)
        if (request.action === 'delete') return { id: request.id, deleted: true }
        return { ...schedule.items.find((item) => item.id === request.id), status: request.patch.active ? 'active' : 'paused' }
      },
    }),
  }
  const { bot, client } = makeBot({ runtime })
  await bot.handleUpdate(messageUpdate({ text: '/schedules' }))
  assert.match(client.sent[0].text, /Запланированные задачи/)
  assert.match(client.sent[0].text, /Деплой/)

  await bot.handleUpdate(messageUpdate({ text: '/schedules pause 1' }))
  assert.deepEqual(edits[0], { id: 'job-1', action: 'update', patch: { active: false }, expectedUpdatedAt: '2026-11-09T00:00:00Z' })
  assert.match(client.sent[1].text, /паузу/)

  await bot.handleUpdate(messageUpdate({ text: '/schedules cancel 2' }))
  assert.match(client.sent[2].text, /Подтверди/)
  assert.equal(edits.length, 1)
  await bot.handleUpdate(messageUpdate({ text: '/schedules cancel 2 confirm' }))
  assert.equal(edits.at(-1).action, 'delete')
  assert.match(client.sent[3].text, /удалена/)
})

test('/settings renders effective settings', async () => {
  const { bot, client } = makeBot({
    runtime: {
      settingsSummary: () => ({
        version: '1.0.0',
        transport: 'webhook',
        interactive: true,
        allowlist: { users: 1, chats: 0 },
        mode: 'all',
        digest: '21:00',
        threads: true,
        tableFiles: true,
        approvalTimeoutMs: 120000,
        receiveFiles: true,
        outboxEnabled: true,
        costMeterEnabled: true,
        budgetAlertEnabled: true,
        buttonsPresets: 2,
      }),
    },
  })
  await bot.handleUpdate(messageUpdate({ text: '/settings' }))
  assert.match(client.sent[0].text, /Настройки/)
  assert.match(client.sent[0].text, /webhook/)
  assert.match(client.sent[0].text, /reply-ветки: вкл/)
})

test('an incoming image is passed through promptIncoming', async () => {
  const promptIncomingCalls = []
  const { bot, client } = makeBot({
    runtime: {
      saveIncoming: async () => ({
        saved: [{ path: '/work/max-inbox/shot.png', name: 'shot.png', type: 'image', bytes: 100 }],
        errors: [],
        dir: '/work/max-inbox',
        promptText: 'Пользователь прислал файлы из MAX:\n• /work/max-inbox/shot.png (image, 100 B)',
      }),
      promptIncoming: async (sessionId, text, files) => {
        promptIncomingCalls.push({ sessionId, text, files })
        return true
      },
    },
  })
  await bot.handleUpdate({
    update_type: 'message_created',
    chat_id: 123456789,
    message: {
      sender: { user_id: 987654321 },
      recipient: { chat_id: 123456789 },
      body: { text: 'что на картинке?', mid: 'img-mid', attachments: [{ type: 'image', payload: { url: 'https://example.test/i.png' } }] },
    },
  })
  assert.equal(promptIncomingCalls.length, 1)
  assert.equal(promptIncomingCalls[0].files[0].path, '/work/max-inbox/shot.png')
  assert.match(client.sent.at(-1).text, /Передано агенту/)
})

test('/say, /diff and /send call their runtime helpers', async () => {
  const calls = { say: [], diff: [], send: [] }
  const { bot, client } = makeBot({
    runtime: {
      say: async (text) => {
        calls.say.push(text)
        return { ok: true }
      },
      diffSession: async (sessionId, options) => {
        calls.diff.push({ sessionId, options })
        return { ok: true, bytes: 42, truncated: false }
      },
      sendFileFromSession: async (sessionId, arg) => {
        calls.send.push({ sessionId, arg })
        return { ok: true, name: 'report.pdf', bytes: 5 }
      },
    },
  })
  await bot.handleUpdate(messageUpdate({ text: '/say привет' }))
  await bot.handleUpdate(messageUpdate({ text: '/diff --staged src' }))
  await bot.handleUpdate(messageUpdate({ text: '/send report.pdf' }))
  assert.deepEqual(calls.say, ['привет'])
  assert.deepEqual(calls.diff, [{ sessionId: 'session-aaaaaaaa', options: { staged: true, path: 'src' } }])
  assert.deepEqual(calls.send, [{ sessionId: 'session-aaaaaaaa', arg: 'report.pdf' }])
  assert.match(client.sent.at(-3).text, /Озвучено/)
  assert.match(client.sent.at(-2).text, /Diff/)
  assert.match(client.sent.at(-1).text, /Отправлено/)
})

test('/schedules mode sets, confirms and clears autonomous policies', async () => {
  const service = {
    async list() {
      return {
        items: [{ id: 'sched-1', title: 'Deploy', status: 'active', kind: 'daily', scheduledAt: '2026-11-10T09:00:00.000Z', target: { kind: 'session', sessionId: 'session-aaaaaaaa' }, updatedAt: 'u1' }],
        total: 1,
      }
    },
  }
  const calls = []
  const { bot, client } = makeBot({
    runtime: {
      scheduleService: () => service,
      schedulePolicies: () => ({}),
      setSchedulePolicy: (id, mode, title) => {
        calls.push({ id, mode, title })
        return { ok: true, mode }
      },
    },
  })
  await bot.handleUpdate(messageUpdate({ text: '/schedules' }))
  assert.match(client.sent.at(-1).text, /Deploy/)

  await bot.handleUpdate(messageUpdate({ text: '/schedules mode 1 read-only' }))
  assert.deepEqual(calls.at(-1), { id: 'sched-1', mode: 'read-only', title: 'Deploy' })

  await bot.handleUpdate(messageUpdate({ text: '/schedules mode 1 auto' }))
  assert.equal(calls.length, 1)
  assert.match(client.sent.at(-1).text, /Подтверди/)

  await bot.handleUpdate(messageUpdate({ text: '/schedules mode 1 auto confirm' }))
  assert.deepEqual(calls.at(-1), { id: 'sched-1', mode: 'auto', title: 'Deploy' })

  await bot.handleUpdate(messageUpdate({ text: '/schedules mode 1 inherit' }))
  assert.deepEqual(calls.at(-1), { id: 'sched-1', mode: 'inherit', title: 'Deploy' })
})

test('/brief asks the runtime for a briefing', async () => {
  const { bot, client } = makeBot({ runtime: { briefing: async () => '📊 **Брифинг** · сегодня' } })
  await bot.handleUpdate(messageUpdate({ text: '/brief' }))
  assert.match(client.sent[0].text, /Брифинг/)
})
