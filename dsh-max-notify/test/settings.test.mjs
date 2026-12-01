import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  writePrivateFile,
} from '../lib/fs-safe.mjs'
import {
  SETTINGS_DEFAULTS,
  SETTINGS_JSON_PATH,
  SETTINGS_KEYS,
  SETTINGS_SCHEMA_VERSION,
  createSettingsApi,
  loadSettings,
  mergeSettings,
  resolveSettingsFile,
  sanitizeSettingsPatch,
  saveSettings,
} from '../lib/settings.mjs'
import { asBoolean, coerceBoolean, parseBoolean } from '../lib/settings-validate.mjs'

function tempDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-max-notify-settings-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

// ---------------------------------------------------------------------------
// lib/fs-safe.mjs — private directories/files
// ---------------------------------------------------------------------------

/** Numeric permission bits of a path (independent of the file type bits). */
function modeOf(path) {
  return statSync(path).mode & 0o777
}

test('ensurePrivateDir creates every missing component with mode 0700', (t) => {
  const directory = tempDir(t)
  const target = join(directory, 'a', 'b', 'c')

  assert.equal(ensurePrivateDir(target), target)
  for (const path of [join(directory, 'a'), join(directory, 'a', 'b'), target]) {
    assert.equal(statSync(path).isDirectory(), true, `${path} must be a directory`)
    assert.equal(modeOf(path), 0o700, `${path} must be 0700`)
  }
})

test('ensurePrivateDir tightens an existing broader directory and is idempotent', (t) => {
  const directory = tempDir(t)
  const target = join(directory, 'inbox')
  mkdirSync(target, { mode: 0o777 })
  chmodSync(target, 0o777) // umask cannot hide the broad mode we want to fix

  assert.equal(ensurePrivateDir(target), target)
  assert.equal(modeOf(target), 0o700)

  assert.equal(ensurePrivateDir(target), target)
  assert.equal(modeOf(target), 0o700, 'a second call must not fail or widen the mode')
})

test('ensurePrivateDir leaves pre-existing ancestors above the target untouched', (t) => {
  const directory = tempDir(t)
  const ancestor = join(directory, 'project')
  mkdirSync(ancestor)
  chmodSync(ancestor, 0o755)

  ensurePrivateDir(join(ancestor, 'data', 'inbox'))
  assert.equal(modeOf(join(ancestor, 'data')), 0o700)
  assert.equal(modeOf(join(ancestor, 'data', 'inbox')), 0o700)
  // The chain may contain /tmp, a home directory or a repository checkout:
  // chmodding pre-existing parents while saving plugin data would be destructive.
  assert.equal(modeOf(ancestor), 0o755, 'pre-existing parent must keep its mode')
})

test('ensurePrivateDir applies exact 0700 even under an aggressive umask', (t) => {
  const directory = tempDir(t)
  const previous = process.umask(0o777)
  let target
  try {
    target = ensurePrivateDir(join(directory, 'umask', 'deep', 'leaf'))
  } finally {
    process.umask(previous)
  }
  for (const path of [join(directory, 'umask'), join(directory, 'umask', 'deep'), target]) {
    assert.equal(modeOf(path), 0o700, `${path} must be chmodded after mkdir`)
  }
})

test('ensurePrivateDir validates paths and refuses non-directory components', (t) => {
  const directory = tempDir(t)
  for (const invalid of ['', '   ', undefined, null, 42, {}]) {
    assert.throws(() => ensurePrivateDir(invalid), TypeError)
  }

  const blocker = join(directory, 'blocker')
  writeFileSync(blocker, 'not a directory')
  const before = modeOf(blocker)
  for (const target of [blocker, join(blocker, 'nested')]) {
    assert.throws(
      () => ensurePrivateDir(target),
      (error) => error.code === 'ENOTDIR' || /not a directory/.test(error.message),
      `ensurePrivateDir(${target}) must fail`,
    )
  }
  assert.equal(modeOf(blocker), before, 'the regular file must never be chmodded')
})

test('writePrivateFile creates a 0700 parent and a 0600 file', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'nested', 'deeper', 'snapshot.json')

  assert.equal(PRIVATE_DIR_MODE, 0o700)
  assert.equal(PRIVATE_FILE_MODE, 0o600)
  assert.equal(writePrivateFile(file, '{"ok":true}\n'), file)
  assert.equal(readFileSync(file, 'utf8'), '{"ok":true}\n')
  assert.equal(modeOf(file), 0o600)
  for (const path of [join(directory, 'nested'), join(directory, 'nested', 'deeper')]) {
    assert.equal(modeOf(path), 0o700, `${path} must be 0700`)
  }

  // An existing file created by an older release with 0644 is tightened too.
  chmodSync(file, 0o644)
  writePrivateFile(file, 'again')
  assert.equal(readFileSync(file, 'utf8'), 'again')
  assert.equal(modeOf(file), 0o600)

  assert.throws(() => writePrivateFile('', 'x'), TypeError)
})

function fakeRequest({ method = 'GET', url = '/', body, headers = {} } = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.resume = () => {}
  req.destroy = () => {}
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
    req.emit('end')
  })
  return req
}

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    end(value) {
      this.body = String(value ?? '')
      this.finished = true
    },
  }
}

async function postSettings(api, body, headers = { 'content-type': 'application/json' }) {
  const res = fakeResponse()
  await api(fakeRequest({ method: 'POST', url: SETTINGS_JSON_PATH, body, headers }), res)
  return res
}

test('shared boolean parser keeps strict and fallback modes', () => {
  const recognized = [
    [true, true],
    ['true', true],
    [' TRUE ', true],
    ['yes', true],
    ['on', true],
    [1, true],
    [false, false],
    ['false', false],
    ['OFF', false],
    ['no', false],
    [0, false],
  ]
  for (const [value, expected] of recognized) {
    assert.equal(parseBoolean(value), expected, `parseBoolean(${JSON.stringify(value)})`)
    assert.equal(coerceBoolean(value), expected, `coerceBoolean(${JSON.stringify(value)})`)
    assert.equal(asBoolean(value, 'fallback'), expected, `asBoolean(${JSON.stringify(value)})`)
  }
  for (const invalid of ['maybe', '', '2', undefined, null, 2, {}, []]) {
    assert.equal(parseBoolean(invalid), undefined, `parseBoolean(${JSON.stringify(invalid)})`)
    assert.throws(() => coerceBoolean(invalid), /must be a boolean/)
    assert.equal(asBoolean(invalid, 'fallback'), 'fallback')
  }
})

test('settings overlay keeps the throwing boolean semantics', () => {
  const result = sanitizeSettingsPatch({ threads: 'maybe', notify: 'yes' })
  assert.equal(result.ok, false)
  assert.deepEqual(result.values, { notify: true })
  assert.match(result.errors[0], /threads: must be a boolean/)
})

test('SETTINGS_KEYS exposes exactly the safe allowlist with defaults', () => {
  assert.deepEqual(Object.keys(SETTINGS_KEYS).sort(), [
    'approvalTimeoutMs',
    'buttonsPresets',
    'digestEnabled',
    'digestTime',
    'messageStyle',
    'mode',
    'nativeIncomingImages',
    'notify',
    'notifyErrors',
    'notifyGoals',
    'notifyJobs',
    'notifySubagents',
    'progress',
    'quietHours',
    'receiveFiles',
    'tableFiles',
    'tableMaxFiles',
    'threads',
    'todoProgress',
    'typing',
    'voiceTranscribe',
    'voiceTts',
    'voiceTtsMaxChars',
    'voiceTtsMode',
    'voiceTtsModel',
    'voiceTtsVoice',
  ])
  assert.deepEqual(SETTINGS_KEYS.mode.values, ['all', 'errors', 'mute'])
  assert.equal(SETTINGS_KEYS.tableMaxFiles.min, 0)
  assert.equal(SETTINGS_KEYS.tableMaxFiles.max, 8)
  assert.equal(SETTINGS_KEYS.approvalTimeoutMs.max, 600000)
  assert.equal(SETTINGS_KEYS.buttonsPresets.maxItems, 6)
  assert.equal(SETTINGS_DEFAULTS.mode, 'all')
  assert.equal(SETTINGS_DEFAULTS.digestTime, '21:00')
  assert.equal(SETTINGS_DEFAULTS.tableMaxFiles, 4)
  assert.equal(SETTINGS_DEFAULTS.approvalTimeoutMs, 120000)
  assert.equal(SETTINGS_DEFAULTS.nativeIncomingImages, true)
  assert.equal(SETTINGS_DEFAULTS.voiceTts, false)
  assert.equal(SETTINGS_DEFAULTS.voiceTtsMode, 'short')
  assert.deepEqual(SETTINGS_DEFAULTS.buttonsPresets, [])
})

test('sanitizeSettingsPatch validates and coerces the full allowlist', () => {
  const result = sanitizeSettingsPatch({
    mode: ' ERRORS ',
    digestEnabled: 'true',
    digestTime: '07:05',
    quietHours: { start: '22:30', end: '06:15' },
    threads: 'off',
    tableFiles: 1,
    tableMaxFiles: '8',
    notify: 'yes',
    progress: 0,
    typing: false,
    approvalTimeoutMs: '600000',
    receiveFiles: true,
    nativeIncomingImages: 'on',
    buttonsPresets: [
      { label: ' Ok ', prompt: ' Do it ' },
      { label: 'B', prompt: 'C' },
    ],
    voiceTranscribe: 'true',
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.ignored, [])
  assert.deepEqual(result.values, {
    mode: 'errors',
    digestEnabled: true,
    digestTime: '07:05',
    quietHours: { start: '22:30', end: '06:15' },
    threads: false,
    tableFiles: true,
    tableMaxFiles: 8,
    notify: true,
    progress: false,
    typing: false,
    approvalTimeoutMs: 600000,
    receiveFiles: true,
    nativeIncomingImages: true,
    buttonsPresets: [
      { label: 'Ok', prompt: 'Do it' },
      { label: 'B', prompt: 'C' },
    ],
    voiceTranscribe: true,
  })
})

test('sanitizeSettingsPatch reports every invalid allowlisted value', () => {
  const result = sanitizeSettingsPatch({
    mode: 'quiet',
    digestEnabled: 'maybe',
    digestTime: '7:5',
    quietHours: { start: '24:00', end: '06:00' },
    tableMaxFiles: 9,
    approvalTimeoutMs: -1,
    buttonsPresets: Array.from({ length: 7 }, () => ({ label: 'a', prompt: 'b' })),
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.values, {})
  assert.equal(result.errors.length, 7)
  for (const key of [
    'mode',
    'digestEnabled',
    'digestTime',
    'quietHours',
    'tableMaxFiles',
    'approvalTimeoutMs',
    'buttonsPresets',
  ]) {
    assert.ok(
      result.errors.some((message) => message.startsWith(`${key}:`)),
      `missing error for ${key}: ${result.errors.join(' | ')}`,
    )
  }
})

test('sanitizeSettingsPatch keeps valid keys of an invalid partial patch', () => {
  const result = sanitizeSettingsPatch({ mode: 'mute', tableMaxFiles: 99 })
  assert.equal(result.ok, false)
  assert.deepEqual(result.values, { mode: 'mute' })
  assert.equal(result.errors.length, 1)
})

test('sanitizeSettingsPatch validates preset shape, sizes and count', () => {
  const cases = [
    [{ buttonsPresets: 'nope' }, /array/],
    [{ buttonsPresets: [{ label: '', prompt: 'p' }] }, /label/],
    [{ buttonsPresets: [{ label: 'x'.repeat(41), prompt: 'p' }] }, /label/],
    [{ buttonsPresets: [{ label: 'l', prompt: '' }] }, /prompt/],
    [{ buttonsPresets: [{ label: 'l', prompt: 'p'.repeat(501) }] }, /prompt/],
    [{ buttonsPresets: Array.from({ length: 7 }, (_, index) => ({ label: `l${index}`, prompt: 'p' })) }, /at most 6/],
    [{ buttonsPresets: [null] }, /item 1/],
  ]
  for (const [patch, pattern] of cases) {
    const result = sanitizeSettingsPatch(patch)
    assert.equal(result.ok, false)
    assert.match(result.errors[0], pattern)
  }
  assert.equal(sanitizeSettingsPatch({ buttonsPresets: [] }).ok, true)
})

test('sanitizeSettingsPatch accepts null/empty optional values and exact limits', () => {
  assert.deepEqual(sanitizeSettingsPatch({ quietHours: null }).values, { quietHours: null })
  assert.equal(sanitizeSettingsPatch({ digestTime: '23:59' }).ok, true)
  assert.equal(sanitizeSettingsPatch({ approvalTimeoutMs: '0' }).ok, true)
})

test('sanitizeSettingsPatch ignores unknown keys with a message and no values', () => {
  const result = sanitizeSettingsPatch({ botToken: 'do-not-leak', mode: 'mute', 'some key': 1 })
  assert.equal(result.ok, true)
  assert.deepEqual(result.values, { mode: 'mute' })
  assert.deepEqual(result.errors, [])
  assert.equal(result.ignored.length, 2)
  assert.match(result.ignored[0], /botToken/)
  assert.doesNotMatch(JSON.stringify(result.ignored), /do-not-leak/)
})

test('sanitizeSettingsPatch rejects non-object patches', () => {
  for (const patch of [null, undefined, [], 'text', 42, true]) {
    const result = sanitizeSettingsPatch(patch)
    assert.equal(result.ok, false)
    assert.match(result.errors[0], /object/)
    assert.deepEqual(result.values, {})
  }
})

test('mergeSettings applies only valid allowlisted overrides and never mutates', () => {
  const config = { mode: 'all', tableMaxFiles: 4, botToken: 'private', quietHours: null }
  const merged = mergeSettings(config, {
    mode: 'mute',
    tableMaxFiles: '2',
    digestTime: 'not-a-time',
    botToken: 'hacked',
    unknown: true,
    quietHours: { start: '22:00', end: '07:00' },
  })
  assert.notEqual(merged, config)
  assert.deepEqual(config, { mode: 'all', tableMaxFiles: 4, botToken: 'private', quietHours: null })
  assert.equal(merged.mode, 'mute')
  assert.equal(merged.tableMaxFiles, 2)
  assert.equal(merged.botToken, 'private')
  assert.equal(merged.digestTime, undefined)
  assert.equal(merged.unknown, undefined)
  assert.deepEqual(merged.quietHours, { start: '22:00', end: '07:00' })
  assert.deepEqual(mergeSettings(null, { mode: 'errors' }), { mode: 'errors' })
  assert.deepEqual(mergeSettings({ mode: 'all' }, null), { mode: 'all' })
})

test('loadSettings returns {} for a missing, corrupt or non-object file', (t) => {
  const directory = tempDir(t)
  const missing = join(directory, 'missing.json')
  assert.deepEqual(loadSettings(missing), {})
  assert.deepEqual(loadSettings(undefined), {})

  const corrupt = join(directory, 'corrupt.json')
  writeFileSync(corrupt, '{oops')
  assert.deepEqual(loadSettings(corrupt), {})

  const array = join(directory, 'array.json')
  writeFileSync(array, '[1,2,3]')
  assert.deepEqual(loadSettings(array), {})
})

test('loadSettings keeps valid values and drops unknown/invalid ones', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'config.json')
  writeFileSync(
    file,
    JSON.stringify({ mode: 'errors', threads: false, tableMaxFiles: 99, botToken: 'private', extra: true }),
  )
  assert.deepEqual(loadSettings(file), { mode: 'errors', threads: false })
})

test('saveSettings writes the versioned overlay atomically with mode 0600', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'nested', 'config.json')
  const saved = saveSettings(file, { mode: 'mute', threads: false })
  assert.equal(SETTINGS_SCHEMA_VERSION, 1)
  assert.deepEqual(saved, { mode: 'mute', threads: false })
  assert.deepEqual(loadSettings(file), saved)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    version: SETTINGS_SCHEMA_VERSION,
    values: saved,
    unknown: {},
  })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(
    readdirSync(join(directory, 'nested')).filter((name) => name.endsWith('.tmp')),
    [],
  )

  saveSettings(file, { mode: 'all' })
  assert.deepEqual(loadSettings(file), { mode: 'all' })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, SETTINGS_SCHEMA_VERSION)
})

test('saveSettings rejects invalid values without touching the existing file', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'config.json')
  saveSettings(file, { mode: 'all' })
  assert.throws(() => saveSettings(file, { tableMaxFiles: 99 }), /invalid settings/)
  assert.throws(() => saveSettings(file, null), /invalid settings/)
  assert.deepEqual(loadSettings(file), { mode: 'all' })
})

test('saveSettings creates every missing overlay directory with 0700', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'home', 'dsh', 'max-notify', 'config.json')

  saveSettings(file, { mode: 'mute' })
  for (const path of [
    join(directory, 'home'),
    join(directory, 'home', 'dsh'),
    join(directory, 'home', 'dsh', 'max-notify'),
  ]) {
    assert.equal(statSync(path).mode & 0o777, 0o700, `${path} must be 0700`)
  }
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('saveSettings tightens a pre-existing wider overlay directory', (t) => {
  const directory = tempDir(t)
  const overlay = join(directory, 'max-notify')
  mkdirSync(overlay)
  chmodSync(overlay, 0o755)
  const file = join(overlay, 'config.json')

  saveSettings(file, { notify: false })
  assert.equal(statSync(overlay).mode & 0o777, 0o700, 'overlay directory must be tightened')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(loadSettings(file), { notify: false })
})

// ---------------------------------------------------------------------------
// Overlay schema version: unknown data survives, future files are never rewritten
// ---------------------------------------------------------------------------

/** Logger stub that records `warn(...)` calls. */
function warnLogger() {
  const warnings = []
  return { warnings, warn: (...args) => warnings.push(args) }
}

test('saveSettings migrates a legacy plain overlay and preserves its unknown keys', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'config.json')
  writeFileSync(
    file,
    JSON.stringify({
      mode: 'errors',
      threads: false,
      botToken: 'do-not-lose',
      externalFlag: { keep: [1, 2] },
      'some key': true,
    }),
  )
  // Unknown keys never leak through the read API.
  assert.deepEqual(loadSettings(file), { mode: 'errors', threads: false })

  const saved = saveSettings(file, mergeSettings(loadSettings(file), { mode: 'mute' }))
  assert.deepEqual(saved, { mode: 'mute', threads: false })
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(written, {
    version: SETTINGS_SCHEMA_VERSION,
    values: { mode: 'mute', threads: false },
    unknown: { botToken: 'do-not-lose', externalFlag: { keep: [1, 2] }, 'some key': true },
  })
  assert.deepEqual(loadSettings(file), { mode: 'mute', threads: false })
  assert.equal(statSync(file).mode & 0o777, 0o600, 'migration keeps the atomic 0600 write')

  // A second save keeps carrying the preserved data over.
  saveSettings(file, { mode: 'all', threads: false })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).unknown, written.unknown)
})

test('versioned overlay keeps unknown values and unknown top-level fields on save', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'config.json')
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        version: 1,
        values: { mode: 'errors', threads: false, futureFlag: 'keep-me' },
        unknown: { preserved: { nested: true }, botToken: 'keep-me-too' },
        metadata: { writtenBy: 'a-newer-release' },
      },
      null,
      2,
    )}\n`,
  )
  assert.deepEqual(loadSettings(file), { mode: 'errors', threads: false })

  saveSettings(file, { mode: 'all' })
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(written.version, SETTINGS_SCHEMA_VERSION)
  assert.deepEqual(written.values, { mode: 'all' })
  assert.deepEqual(written.unknown, {
    preserved: { nested: true },
    botToken: 'keep-me-too',
    futureFlag: 'keep-me',
  })
  assert.deepEqual(written.metadata, { writtenBy: 'a-newer-release' })
  assert.deepEqual(loadSettings(file), { mode: 'all' })
})

test('a newer schema version is preserved, refused and never overwritten', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'config.json')
  const original = `${JSON.stringify(
    { version: 99, values: { mode: 'mute', threads: false }, unknown: { fromFuture: true } },
    null,
    2,
  )}\n`
  writeFileSync(file, original)
  // This release cannot know what a newer format means, so it must not guess.
  assert.deepEqual(loadSettings(file), {})

  const logger = warnLogger()
  assert.throws(
    () => saveSettings(file, { mode: 'all' }, { logger }),
    (error) =>
      error.code === 'SETTINGS_FUTURE_VERSION' &&
      error.storedVersion === 99 &&
      /99/.test(error.message) &&
      /refusing to overwrite/.test(error.message),
  )
  assert.equal(readFileSync(file, 'utf8'), original, 'the future-version file is byte-for-byte intact')
  assert.equal(logger.warnings.length, 1)
  assert.match(String(logger.warnings[0][0]), /unsupported format version/)
  assert.equal(logger.warnings[0][1], file)
  assert.equal(String(logger.warnings[0][2]), '99')
  assert.equal(logger.warnings[0][3], SETTINGS_SCHEMA_VERSION)
})

test('an unparseable or malformed version marker also blocks writes', (t) => {
  const directory = tempDir(t)
  for (const [index, stored] of [
    { version: 'v2', values: { mode: 'mute' } },
    { version: null, values: { mode: 'mute' } },
    { version: 1.5, values: { mode: 'mute' } },
    { version: 1, values: ['not', 'an', 'object'] },
    { version: 1, values: {}, unknown: 'not-an-object' },
  ].entries()) {
    const file = join(directory, `config-${index}.json`)
    const original = `${JSON.stringify(stored, null, 2)}\n`
    writeFileSync(file, original)
    assert.deepEqual(loadSettings(file), {}, `loadSettings must not interpret ${original}`)
    assert.throws(() => saveSettings(file, { mode: 'all' }), /not supported by this release/)
    assert.equal(readFileSync(file, 'utf8'), original, 'the unknown-format file must stay intact')
  }
})

test('createSettingsApi answers 409 for a future-version overlay and keeps the file', async (t) => {
  const file = join(tempDir(t), 'config.json')
  const original = `${JSON.stringify({ version: 7, values: { mode: 'mute' }, unknown: { keep: 1 } })}\n`
  writeFileSync(file, original)
  const logger = warnLogger()
  const api = createSettingsApi({ file, logger })

  const res = await postSettings(api, { mode: 'all' })
  assert.equal(res.statusCode, 409)
  const payload = JSON.parse(res.body)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /newer version/)
  assert.equal(payload.storedVersion, 7)
  assert.equal(payload.schemaVersion, SETTINGS_SCHEMA_VERSION)
  assert.equal(readFileSync(file, 'utf8'), original)
  assert.equal(logger.warnings.length, 1)
})

test('POST preserves legacy unknown keys and never exposes them through GET/POST values', async (t) => {
  const file = join(tempDir(t), 'config.json')
  writeFileSync(file, JSON.stringify({ mode: 'errors', botToken: 'legacy-secret', extra: 1 }))
  const api = createSettingsApi({ file, getValues: () => loadSettings(file) })

  const getRes = fakeResponse()
  await api(fakeRequest({ method: 'GET', url: SETTINGS_JSON_PATH }), getRes)
  assert.equal(getRes.statusCode, 200)
  assert.deepEqual(JSON.parse(getRes.body).values, { mode: 'errors' })
  assert.doesNotMatch(getRes.body, /legacy-secret/)

  const postRes = await postSettings(api, { threads: false, botToken: 'new-secret' })
  assert.equal(postRes.statusCode, 200)
  const payload = JSON.parse(postRes.body)
  assert.deepEqual(payload.values, { mode: 'errors', threads: false })
  assert.equal(payload.values.botToken, undefined, 'unknown patch keys never enter the values map')
  assert.equal(payload.ignored.length, 1)
  assert.doesNotMatch(postRes.body, /legacy-secret|new-secret/)

  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(written.values, { mode: 'errors', threads: false })
  assert.equal(written.unknown.botToken, 'legacy-secret')
  assert.equal(written.unknown.extra, 1)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /new-secret/)
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('a corrupt overlay still loads as {} and a save replaces it with the versioned shape', (t) => {
  const directory = tempDir(t)
  const file = join(directory, 'config.json')
  writeFileSync(file, '{oops')
  assert.deepEqual(loadSettings(file), {})
  saveSettings(file, { mode: 'mute' })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    version: SETTINGS_SCHEMA_VERSION,
    values: { mode: 'mute' },
    unknown: {},
  })
})

test('legacy createSettingsApi stays compatible with the DSH client integration', async (t) => {
  const file = join(tempDir(t), 'config.json')
  const api = createSettingsApi({
    file,
    getValues: () => ({ mode: 'all', notify: true }),
    getStatus: () => ({ transport: 'polling' }),
    getVersion: () => '3.0.0',
  })

  const getRes = fakeResponse()
  await api(fakeRequest({ method: 'GET', url: SETTINGS_JSON_PATH }), getRes)
  assert.equal(getRes.statusCode, 200)
  assert.deepEqual(JSON.parse(getRes.body), {
    ok: true,
    values: { mode: 'all', notify: true },
    status: { transport: 'polling' },
    version: '3.0.0',
  })

  const postRes = fakeResponse()
  await api(
    fakeRequest({
      method: 'POST',
      url: SETTINGS_JSON_PATH,
      body: { mode: 'mute', botToken: 'do-not-save' },
      headers: { 'content-type': 'application/json' },
    }),
    postRes,
  )
  assert.equal(postRes.statusCode, 200)
  const data = JSON.parse(postRes.body)
  assert.equal(data.values.mode, 'mute')
  assert.equal(data.values.notify, true)
  assert.equal(data.restartRequired, true)
  assert.equal(data.ignored.length, 1)
  assert.deepEqual(loadSettings(file), { mode: 'mute' })
})

// Negative transport cases restored from the removed standalone HTML handler;
// they now exercise the JSON-only createSettingsApi (the host owns auth/routes).
test('createSettingsApi rejects unsupported methods with 405', async (t) => {
  const api = createSettingsApi({ file: join(tempDir(t), 'config.json') })
  const res = fakeResponse()
  await api(fakeRequest({ method: 'PUT', url: SETTINGS_JSON_PATH }), res)
  assert.equal(res.statusCode, 405)
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'method not allowed' })
})

test('createSettingsApi rejects an oversized body with 413', async (t) => {
  const file = join(tempDir(t), 'config.json')
  const api = createSettingsApi({ file })

  const tooBig = await postSettings(api, 'x'.repeat(70 * 1024))
  assert.equal(tooBig.statusCode, 413)
  assert.deepEqual(JSON.parse(tooBig.body), { ok: false, error: 'request body too large' })
  assert.equal(existsSync(file), false)

  // The declared content-length is rejected before any body is read.
  const declared = fakeResponse()
  await api(fakeRequest({
    method: 'POST',
    url: SETTINGS_JSON_PATH,
    body: '{}',
    headers: { 'content-type': 'application/json', 'content-length': '999999' },
  }), declared)
  assert.equal(declared.statusCode, 413)
})

test('createSettingsApi rejects an aborted body with 400', async (t) => {
  const api = createSettingsApi({ file: join(tempDir(t), 'config.json') })
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = SETTINGS_JSON_PATH
  req.headers = {}
  req.resume = () => {}
  const res = fakeResponse()
  queueMicrotask(() => req.emit('aborted'))
  await api(req, res)
  assert.equal(res.statusCode, 400)
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'cannot read request body' })
})

test('createSettingsApi answers 500 when the settings file cannot be written', async (t) => {
  const directory = tempDir(t)
  const blocker = join(directory, 'blocker')
  writeFileSync(blocker, 'not a directory')
  const api = createSettingsApi({ file: join(blocker, 'config.json') })
  const res = await postSettings(api, { mode: 'mute' })
  assert.equal(res.statusCode, 500)
  assert.deepEqual(JSON.parse(res.body), { ok: false, error: 'cannot save settings' })
})

test('resolveSettingsFile honors settingsFile and falls back outside the repository', () => {
  assert.equal(resolveSettingsFile({ settingsFile: '/tmp/custom-settings.json' }), '/tmp/custom-settings.json')
  assert.match(resolveSettingsFile({}), /max-notify[\\/]config\.json$/)
})

test('TTS settings validate and onSave applies them live', async (t) => {
  const file = join(tempDir(t), 'config.json')
  const applied = []
  const api = createSettingsApi({
    file,
    getValues: () => ({ voiceTts: false }),
    onSave: async (values) => {
      applied.push(values)
      return { applied: values, restartRequired: false }
    },
  })
  const res = fakeResponse()
  await api(fakeRequest({
    method: 'POST',
    body: { voiceTts: true, voiceTtsMode: 'always', voiceTtsVoice: 'alloy', voiceTtsMaxChars: 900 },
  }), res)
  assert.equal(res.statusCode, 200)
  const payload = JSON.parse(res.body)
  assert.equal(payload.restartRequired, false)
  assert.deepEqual(payload.applied, {
    voiceTts: true,
    voiceTtsMode: 'always',
    voiceTtsVoice: 'alloy',
    voiceTtsMaxChars: 900,
  })
  assert.equal(applied.length, 1)
  assert.equal(loadSettings(file).voiceTts, true)
})
