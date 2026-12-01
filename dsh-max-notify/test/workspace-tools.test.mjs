import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyUploadType,
  formatBytes,
  resolveSendFile,
  runGitDiff,
  WORKSPACE_LIMITS,
} from '../lib/workspace-tools.mjs'
import { formatBytes as sharedFormatBytes } from '../lib/format.mjs'

const root = mkdtempSync(join(tmpdir(), 'dsh-max-workspace-'))
const cwd = join(root, 'session')
const outside = join(root, 'outside')
mkdirSync(cwd)
mkdirSync(outside)
const insideFile = join(cwd, 'report.pdf')
writeFileSync(insideFile, 'hello')
writeFileSync(join(cwd, 'shot.png'), Buffer.from([1, 2, 3]))
const outsideFile = join(outside, 'secret.txt')
writeFileSync(outsideFile, 'secret')
const link = join(cwd, 'link-outside')
symlinkSync(outsideFile, link)

test('classifyUploadType maps image/audio/file', () => {
  assert.equal(classifyUploadType('a.PNG'), 'image')
  assert.equal(classifyUploadType('/tmp/voice.ogg'), 'audio')
  assert.equal(classifyUploadType('report.pdf'), 'file')
})

test('runGitDiff passes safe args and returns the diff', async () => {
  let captured
  const execFileImpl = async (file, args) => {
    captured = { file, args }
    return { stdout: 'diff --git a/x b/x\n+hello', stderr: '' }
  }
  const result = await runGitDiff({ cwd, path: 'src', staged: true, execFileImpl })
  assert.equal(result.ok, true)
  assert.match(result.diff, /diff --git/)
  assert.deepEqual(captured, { file: 'git', args: ['-C', cwd, 'diff', '--staged', '--', 'src'] })
})

test('runGitDiff reports empty, truncated and non-git cases', async () => {
  assert.equal((await runGitDiff({ cwd, execFileImpl: async () => ({ stdout: '  ' }) })).empty, true)
  const huge = 'x'.repeat(100)
  const truncated = await runGitDiff({ cwd, maxBytes: 10, execFileImpl: async () => ({ stdout: huge }) })
  assert.equal(truncated.truncated, true)
  assert.match(truncated.diff, /усечён/)
  const failed = await runGitDiff({
    cwd,
    execFileImpl: async () => {
      throw new Error('fatal: not a git repository')
    },
  })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /git-репозиторий/)
})

test('runGitDiff enforces the byte cap on Cyrillic text without breaking UTF-8', async () => {
  const stdout = 'привет мир\n'.repeat(120) // 19 UTF-8 bytes per line
  assert.ok(Buffer.byteLength(stdout, 'utf8') > 200)
  const result = await runGitDiff({
    cwd,
    maxBytes: 200,
    execFileImpl: async () => ({ stdout }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.truncated, true)
  assert.equal(result.empty, false)
  assert.equal(result.bytes, Buffer.byteLength(stdout, 'utf8'), 'bytes reports the full original size')
  assert.ok(
    Buffer.byteLength(result.diff, 'utf8') <= 200,
    `returned diff must respect the byte cap, got ${Buffer.byteLength(result.diff, 'utf8')}`,
  )
  assert.match(result.diff, /усечён/)
  // Valid UTF-8: no replacement character and a loss-free encode/decode round-trip.
  assert.equal(result.diff.includes('\uFFFD'), false)
  assert.equal(Buffer.from(result.diff, 'utf8').toString('utf8'), result.diff)
  // The payload before the notice contains whole code points only.
  const body = result.diff.split('\n… diff усечён')[0]
  assert.ok(body.length > 0)
  for (const char of body) assert.ok('привет мир\n'.includes(char), `broken code point ${JSON.stringify(char)}`)
})

test('runGitDiff never splits an astral code point when truncating', async () => {
  const stdout = '😀'.repeat(20) // 4 UTF-8 bytes per emoji
  const result = await runGitDiff({
    cwd,
    maxBytes: 40,
    execFileImpl: async () => ({ stdout }),
  })
  assert.equal(result.truncated, true)
  assert.equal(result.bytes, 80)
  assert.ok(Buffer.byteLength(result.diff, 'utf8') <= 40)
  assert.equal(result.diff.includes('\uFFFD'), false)
  const body = result.diff.split('\n… diff усечён')[0]
  assert.ok(body.length > 0)
  // for..of iterates code points: a lone surrogate would surface as its own char.
  for (const char of body) assert.equal(char, '😀')
})

test('resolveSendFile allows files inside cwd and rejects outside paths', () => {
  const ok = resolveSendFile({ cwd, arg: 'report.pdf' })
  assert.equal(ok.ok, true)
  assert.equal(ok.type, 'file')
  assert.equal(ok.bytes, 5)
  assert.equal(resolveSendFile({ cwd, arg: 'shot.png' }).type, 'image')
  assert.equal(resolveSendFile({ cwd, arg: '../outside/secret.txt' }).ok, false)
  assert.equal(resolveSendFile({ cwd, arg: link }).ok, false)
  assert.equal(resolveSendFile({ cwd, arg: outsideFile }).ok, false)
  assert.equal(resolveSendFile({ cwd, arg: '../outside/secret.txt', allowOutside: true }).ok, true)
  assert.equal(resolveSendFile({ cwd, arg: '' }).ok, false)
  assert.equal(resolveSendFile({ cwd, arg: 'missing.txt' }).ok, false)
})

test('resolveSendFile enforces the size limit', () => {
  const big = join(cwd, 'big.bin')
  writeFileSync(big, Buffer.alloc(100))
  assert.equal(resolveSendFile({ cwd, arg: 'big.bin', maxBytes: 10 }).ok, false)
  assert.equal(resolveSendFile({ cwd, arg: 'big.bin', maxBytes: 1000 }).ok, true)
})

test('formatBytes and limits are stable', () => {
  assert.equal(formatBytes, sharedFormatBytes, 'workspace-tools re-exports the shared helper')
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  // Consolidated with incoming.mjs: sizes past 1 GiB now render as GB
  // (workspace-tools used to keep printing MB with one decimal).
  assert.equal(formatBytes(1.5 * 1024 ** 3), '1.50 GB')
  assert.equal(WORKSPACE_LIMITS.maxDiffBytes, 1024 * 1024)
})
