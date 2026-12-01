/**
 * Private filesystem primitives (`lib/fs-safe.mjs`).
 *
 * Contract under test:
 *  - the symlink policy: a symlinked target directory or file is refused with
 *    `refuse to use a symlink for private data: <path>`; the link is never
 *    followed, nothing outside the private tree is written or chmodded, and the
 *    outside object keeps its content and mode;
 *  - `writePrivateFileAtomic` is crash-safe: unique 0600 tmp file next to the
 *    target, fsync, rename over the old file, no leftover tmp files, a valid
 *    JSON document and 0600/0700 permissions even under an aggressive umask;
 *  - the heartbeat written by `apply()` goes through that atomic writer, so the
 *    file on disk is always a complete JSON snapshot.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep the plugin's default state away from the live DSH home: the heartbeat
// integration test imports index.js, which reads DSH_HOME on import/apply.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'dsh-max-notify-fs-safe-home-'))
process.env.DSH_HOME = TEST_HOME

const {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  writePrivateFile,
  writePrivateFileAtomic,
} = await import('../lib/fs-safe.mjs')
const { apply } = await import('../index.js')
const { createFakeClient, createFakeCtx } = await import('./helpers/fakes.mjs')

test.after(() => {
  rmSync(TEST_HOME, { recursive: true, force: true })
})

function tempDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-max-notify-fs-safe-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** Numeric permission bits of a path (independent of the file type bits). */
function modeOf(path) {
  return statSync(path).mode & 0o777
}

/** Names of half-written files a crashed atomic writer could leave behind. */
function tmpLeftovers(directory) {
  return readdirSync(directory).filter((name) => name.endsWith('.tmp'))
}

const isSymlink = (path) => lstatSync(path).isSymbolicLink()

// ---------------------------------------------------------------------------
// Symlink policy
// ---------------------------------------------------------------------------

test('ensurePrivateDir refuses a symlinked target directory and never touches the link target', (t) => {
  const directory = tempDir(t)
  const outside = join(directory, 'outside-data')
  mkdirSync(outside, { mode: 0o755 })
  chmodSync(outside, 0o755) // umask cannot hide the mode we want to preserve
  const link = join(directory, 'private-link')
  symlinkSync(outside, link, 'dir')

  assert.throws(
    () => ensurePrivateDir(link),
    (error) => {
      assert.equal(error.message, `refuse to use a symlink for private data: ${link}`)
      assert.equal(error.path, link)
      return true
    },
  )

  // The outside directory keeps its broad mode: a refused call must not chmod
  // through the link (which would silently harden the wrong directory) …
  assert.equal(modeOf(outside), 0o755, 'the symlink target must keep its mode')
  // … and the link itself is neither replaced nor chmodded/re-pointed.
  assert.equal(isSymlink(link), true, 'the symlink must survive the refusal')
  assert.equal(modeOf(directory), 0o700)
})

test('ensurePrivateDir refuses a symlinked target nested under a private directory', (t) => {
  const directory = tempDir(t)
  const outside = join(directory, 'outside')
  mkdirSync(outside, { mode: 0o755 })
  chmodSync(outside, 0o755)

  // A private root that exists as a real 0700 directory, with one symlinked
  // child: the child is the target passed by the caller.
  const privateRoot = join(directory, 'private')
  ensurePrivateDir(privateRoot)
  const link = join(privateRoot, 'inbox')
  symlinkSync(outside, link, 'dir')

  assert.throws(() => ensurePrivateDir(link), /refuse to use a symlink for private data: /)
  assert.equal(modeOf(privateRoot), 0o700, 'the real private root is still tightened')
  assert.equal(modeOf(outside), 0o755, 'the outside directory must keep its mode')
  assert.deepEqual(readdirSync(outside), [], 'nothing may be created through the link')
})

test('writePrivateFile refuses a symlinked file and never writes through it', (t) => {
  const directory = tempDir(t)
  const outsideFile = join(directory, 'outside.json')
  writeFileSync(outsideFile, '{"secret":true}\n')
  chmodSync(outsideFile, 0o644)
  const link = join(directory, 'heartbeat.json')
  symlinkSync(outsideFile, link)

  for (const write of [
    () => writePrivateFile(link, '{"pwned":true}\n'),
    () => writePrivateFileAtomic(link, '{"pwned":true}\n'),
  ]) {
    assert.throws(
      write,
      (error) => {
        assert.equal(error.message, `refuse to use a symlink for private data: ${link}`)
        return true
      },
    )
    assert.equal(readFileSync(outsideFile, 'utf8'), '{"secret":true}\n', 'the link target must not be overwritten')
    assert.equal(modeOf(outsideFile), 0o644, 'the link target must not be chmodded')
    assert.equal(isSymlink(link), true, 'the file symlink must survive the refusal')
  }
})

test('writePrivateFileAtomic refuses a symlinked parent directory', (t) => {
  const directory = tempDir(t)
  const outside = join(directory, 'outside-dir')
  mkdirSync(outside)
  chmodSync(outside, 0o755)
  const link = join(directory, 'link-dir')
  symlinkSync(outside, link, 'dir')

  assert.throws(
    () => writePrivateFileAtomic(join(link, 'heartbeat.json'), '{}\n'),
    /refuse to use a symlink for private data: /,
  )
  assert.deepEqual(readdirSync(outside), [], 'no file may be created through the link')
  assert.equal(modeOf(outside), 0o755, 'the outside directory must keep its mode')
})

// ---------------------------------------------------------------------------
// writePrivateFileAtomic
// ---------------------------------------------------------------------------

test('writePrivateFileAtomic writes 0600 JSON atomically and replaces the old file', (t) => {
  const directory = tempDir(t)
  const target = join(directory, 'state', 'heartbeat.json')
  mkdirSync(join(directory, 'state'), { mode: 0o777 })
  chmodSync(join(directory, 'state'), 0o777) // an older release may have left 0755/0777

  // A stale, broadly readable, truncated previous file.
  writeFileSync(target, '{"old":tru')
  chmodSync(target, 0o644)

  const payload = { ok: true, at: 42, nested: { list: [1, 2, 3] } }
  assert.equal(writePrivateFileAtomic(target, `${JSON.stringify(payload, null, 2)}\n`), target)

  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), payload)
  assert.equal(modeOf(target), PRIVATE_FILE_MODE)
  assert.equal(modeOf(join(directory, 'state')), PRIVATE_DIR_MODE, 'the private parent is tightened')
  assert.deepEqual(tmpLeftovers(join(directory, 'state')), [], 'the tmp file must be renamed away')
  assert.deepEqual(tmpLeftovers(directory), [])

  // A second write must replace the file just as safely.
  assert.equal(writePrivateFileAtomic(target, '{"ok":false}\n'), target)
  assert.equal(readFileSync(target, 'utf8'), '{"ok":false}\n')
  assert.equal(modeOf(target), 0o600)
  assert.deepEqual(tmpLeftovers(join(directory, 'state')), [])
})

test('writePrivateFileAtomic keeps exact 0600/0700 under an aggressive umask', (t) => {
  const directory = tempDir(t)
  const target = join(directory, 'umask', 'deep', 'heartbeat.json')
  const previous = process.umask(0o777)
  try {
    writePrivateFileAtomic(target, '{"ok":true}\n')
  } finally {
    process.umask(previous)
  }
  for (const path of [join(directory, 'umask'), join(directory, 'umask', 'deep')]) {
    assert.equal(modeOf(path), 0o700, `${path} must be chmodded after mkdir`)
  }
  assert.equal(modeOf(target), 0o600, 'fchmod must restore the owner bits stripped by the umask')
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { ok: true })
})

test('writePrivateFileAtomic removes its tmp file when the write fails', (t) => {
  const directory = tempDir(t)
  const target = join(directory, 'heartbeat.json')

  // BigInt data makes writeFileSync throw after the tmp file was opened: the
  // crash-safety contract still requires the tmp file to be cleaned up.
  assert.throws(() => writePrivateFileAtomic(target, 10n), TypeError)
  assert.equal(existsSync(target), false, 'a failed write must not leave a target file')
  assert.deepEqual(tmpLeftovers(directory), [], 'a failed write must not leave a tmp file')
})

test('writePrivateFileAtomic validates its arguments', () => {
  for (const invalid of ['', '   ', undefined, null, 42, {}]) {
    assert.throws(() => writePrivateFileAtomic(invalid, 'x'), TypeError)
  }
})

// ---------------------------------------------------------------------------
// Heartbeat integration
// ---------------------------------------------------------------------------

test('apply writes the heartbeat through the atomic writer as valid JSON', async (t) => {
  const directory = tempDir(t)
  const heartbeatFile = join(directory, 'heartbeat', 'health.json')
  const fake = createFakeCtx()
  const client = createFakeClient()

  apply(
    fake.ctx,
    {
      botToken: 'test-token',
      chatId: '123456789',
      allowedChatIds: ['123456789'],
      dryRun: true,
      minIntervalMs: 0,
      requestTimeoutMs: 1000,
      heartbeatFile,
      stateFile: join(directory, 'state.json'),
      outboxFile: join(directory, 'outbox.json'),
      settingsFile: join(directory, 'settings.json'),
      auditFile: join(directory, 'audit.jsonl'),
    },
    { createClient: () => client },
  )
  t.after(() => fake.disposeEffects())

  assert.ok(fake.effects.length >= 1, 'apply must register the Cordis effect that writes the heartbeat')
  assert.ok(existsSync(heartbeatFile), 'the effect must write the first heartbeat')

  const raw = readFileSync(heartbeatFile, 'utf8')
  const snapshot = JSON.parse(raw) // a truncated write would throw here
  assert.equal(typeof snapshot, 'object')
  assert.ok(snapshot !== null)
  assert.equal(typeof snapshot.startedAt, 'number')
  assert.equal(typeof snapshot.version, 'string')

  assert.equal(modeOf(heartbeatFile), PRIVATE_FILE_MODE, 'the heartbeat must be 0600')
  assert.equal(modeOf(join(directory, 'heartbeat')), PRIVATE_DIR_MODE, 'the heartbeat dir must be 0700')
  assert.deepEqual(tmpLeftovers(join(directory, 'heartbeat')), [], 'the atomic writer must not leak tmp files')

  // Teardown (and a repeated disposer call, as in HMR) must not corrupt the file.
  await fake.disposeEffects()
  await fake.disposeEffects()
  const afterDispose = readFileSync(heartbeatFile, 'utf8')
  assert.deepEqual(JSON.parse(afterDispose), snapshot, 'dispose must leave a complete heartbeat')
})
