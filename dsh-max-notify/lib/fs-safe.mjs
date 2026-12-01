/**
 * Private filesystem primitives for plugin data.
 *
 * Why a helper instead of `mkdirSync(dir, { recursive: true, mode: 0o700 })`:
 *  - the requested mode of a *newly created* directory is masked by the process
 *    umask, so a permissive umask can strip owner bits from every component;
 *  - an *existing* directory is never re-tightened: one created by an older
 *    release or by the operator with 0755/0777 keeps exposing private file names
 *    even after the plugin "fixed" its permissions;
 *  - with the recursive call it is impossible to tell created components from
 *    pre-existing ones (relevant for the safety rule below).
 *
 * Permission policy:
 *  - every component this helper creates gets exactly 0700 — the mode is applied
 *    by `mkdir` and re-applied by `chmod` immediately, so an unusual umask cannot
 *    leave a directory without owner access (chmod is done before the next
 *    component is created, which is what makes umask 0777 survivable);
 *  - the target directory itself is tightened to 0700 even when it already
 *    exists (an inbox/overlay dir from an older release may be 0755);
 *  - existing *ancestors above* the first created component are deliberately left
 *    untouched: the chain may contain `/tmp`, the user's home or the repository
 *    root, and chmodding those while saving a plugin file would be destructive.
 *    Only the target and the components created for it are chmodded.
 *
 * Symlink policy (defence against writing private data outside the private
 * directory tree):
 *  - every path the helper touches is inspected with `lstat`, never with
 *    `stat`, so a link is visible as a link;
 *  - a *target* that already exists as a symlink is refused with
 *    `refuse to use a symlink for private data: <path>` — a directory or file
 *    link would otherwise redirect the 0600 write and the 0700 chmod to an
 *    arbitrary location chosen by whoever planted the link;
 *  - a component the helper is about to create but which already exists as a
 *    symlink (a concurrent writer won the race, or the path was swapped) is
 *    refused the same way; chmod is never applied to a link either, so a
 *    pre-existing link at the target cannot be "tightened" through;
 *  - pre-existing real ancestors above the target keep their current behavior:
 *    they are followed for path resolution and never chmodded, because the
 *    chain may legitimately contain system or home-directory links and
 *    rewriting their modes while saving a plugin file would be destructive.
 *
 * chmod is best effort and never throws: filesystems without POSIX modes (FAT,
 * some network mounts) or an existing path owned by somebody else (EPERM) must
 * not stop the caller from writing the actual file, which is still attempted
 * with mode 0600. Directory creation failures ARE propagated: without the
 * directory the caller cannot continue.
 */
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, parse, resolve } from 'node:path'

/** Mode for directories that hold private plugin data (state, settings, inbox). */
export const PRIVATE_DIR_MODE = 0o700

/** Mode for files that hold private plugin data (state, settings, heartbeat). */
export const PRIVATE_FILE_MODE = 0o600

/** Flag set used for a private file write; O_NOFOLLOW is missing on Windows. */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0

function assertPath(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${label} is required`)
}

/** The one and only policy error for symlinked private paths. */
function symlinkRefusal(path) {
  const error = new Error(`refuse to use a symlink for private data: ${path}`)
  error.code = 'ELOOP'
  error.path = path
  return error
}

/** lstat that returns undefined for a missing path but propagates other errors. */
function lstatOrUndefined(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** Best-effort chmod: permission tightening must never break a save, and a link is never followed. */
function tighten(path, mode) {
  try {
    if (lstatSync(path).isSymbolicLink()) return
    chmodSync(path, mode)
  } catch {
    // Best effort: see the module comment (FAT/network mounts, EPERM, ...).
  }
}

function notADirectoryError(path) {
  const error = new Error(`not a directory: ${path}`)
  error.code = 'ENOTDIR'
  error.path = path
  return error
}

/**
 * Create `dir` and every missing ancestor with mode 0700, then tighten the final
 * directory to 0700. Already existing directories above the created chain are
 * never chmodded. A symlinked target (or a symlink won in a creation race) is
 * refused instead of being followed. Idempotent and safe to call before every
 * write.
 *
 * @param {string} dir directory path (absolute or relative to `cwd`)
 * @param {{mode?: number}} [options]
 * @returns {string} the resolved absolute directory path
 * @throws {TypeError} for an empty/non-string path
 * @throws {NodeJS.ErrnoException} with code ELOOP when the target is a symlink
 * @throws {NodeJS.ErrnoException} when a component exists but is not a directory
 *   or cannot be created
 */
export function ensurePrivateDir(dir, { mode = PRIVATE_DIR_MODE } = {}) {
  assertPath(dir, 'directory path')
  const target = resolve(dir)

  // Collect the missing tail of the path, stopping at the first existing
  // directory (or at a non-directory, which is an error). `lstat` keeps a
  // symlinked target visible instead of silently resolving it.
  const missing = []
  let current = target
  for (;;) {
    const stats = lstatOrUndefined(current)
    if (stats) {
      if (stats.isSymbolicLink()) {
        if (current === target) throw symlinkRefusal(current)
        // A pre-existing ancestor link is followed for resolution and left
        // untouched, exactly like a pre-existing real ancestor directory.
        if (!statSync(current).isDirectory()) throw notADirectoryError(current)
        break
      }
      if (!stats.isDirectory()) throw notADirectoryError(current)
      break
    }
    missing.push(current)
    const parent = dirname(current)
    if (parent === current) break // filesystem root: nothing above it
    current = parent
  }

  // Create from the topmost missing component down; chmod each one before
  // creating the next so an aggressive umask cannot lock us out of our own path.
  for (const path of missing.reverse()) {
    try {
      mkdirSync(path, { mode })
    } catch (error) {
      // A concurrent writer may have won the race; an existing real directory is
      // fine, a symlink is not: following it would move the private data.
      if (error?.code !== 'EEXIST') throw error
      const stats = lstatOrUndefined(path)
      if (stats?.isSymbolicLink()) throw symlinkRefusal(path)
      if (!stats?.isDirectory()) throw notADirectoryError(path)
    }
    tighten(path, mode)
  }

  // Tighten a pre-existing target as well (e.g. `max-notify` from 1.8 with 0755).
  // Symlinks were rejected above and tighten() skips links again, so chmod can
  // never be applied through a link. The filesystem root is never chmodded.
  if (target !== parse(target).root) tighten(target, mode)

  return target
}

/**
 * Best-effort fsync of a directory so a preceding rename is durable after a
 * crash. Opening a directory read-only works on POSIX; platforms that refuse it
 * are ignored — the data file itself has already been fsynced.
 */
function fsyncDirectory(directory) {
  let fd
  try {
    fd = openSync(directory, 'r')
    fsyncSync(fd)
  } catch {
    // Directory fsync is not portable; the file fsync is the hard guarantee.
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

/** Open a private file for writing without ever following a symlink. */
function openPrivateFile(target, { exclusive = false, truncate = false } = {}) {
  let flags = constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW
  if (exclusive) flags |= constants.O_EXCL
  if (truncate) flags |= constants.O_TRUNC
  try {
    return openSync(target, flags, PRIVATE_FILE_MODE)
  } catch (error) {
    if (error?.code === 'ELOOP') throw symlinkRefusal(target)
    throw error
  }
}

/** Write `data` to an already-open private fd, keeping the exact 0600 mode under any umask. */
function writePrivateFd(fd, data, mode) {
  try {
    fchmodSync(fd, mode)
  } catch {
    // Best effort (see the module comment); the open mode still applies.
  }
  writeFileSync(fd, data)
}

/**
 * Convenience for small, idempotent private snapshots (settings overlay, a
 * legacy caller): ensures the 0700 parent directory, writes the file with mode
 * 0600 and tightens an existing file to 0600. Non-atomic by design: a crash in
 * the middle can truncate the file, so anything that must survive a crash
 * (heartbeat, durable state) must use {@link writePrivateFileAtomic}.
 *
 * A symlinked target is refused (`ELOOP`, message
 * `refuse to use a symlink for private data: <path>`) and never followed, so
 * this helper cannot write through a link into an attacker-chosen location.
 *
 * @param {string} file file path (absolute or relative to `cwd`)
 * @param {string|Buffer|Uint8Array} data
 * @param {{mode?: number}} [options]
 * @returns {string} the resolved absolute file path
 */
export function writePrivateFile(file, data, { mode = PRIVATE_FILE_MODE } = {}) {
  assertPath(file, 'file path')
  const target = resolve(file)
  const existing = lstatOrUndefined(target)
  if (existing?.isSymbolicLink()) throw symlinkRefusal(target)
  ensurePrivateDir(dirname(target))
  // Re-check after creating the parent: a concurrent writer could have swapped
  // the target for a link in the meantime. openPrivateFile uses O_NOFOLLOW as
  // the hard guarantee on POSIX.
  if (lstatOrUndefined(target)?.isSymbolicLink()) throw symlinkRefusal(target)
  const fd = openPrivateFile(target, { truncate: true })
  try {
    writePrivateFd(fd, data, mode)
  } finally {
    try {
      closeSync(fd)
    } catch {
      // already closed
    }
  }
  tighten(target, mode)
  return target
}

/**
 * Crash-safe private file write: ensure the 0700 parent, write a unique 0600
 * tmp file next to the target, fsync the file, rename it over the target and
 * best-effort fsync the directory. A crash therefore leaves either the previous
 * complete file or the new complete file, never a truncated one.
 *
 * A symlinked *target* is refused before anything is written and is never
 * followed or chmodded through; `rename` replaces a link with the real file
 * rather than writing through it, but the explicit refusal keeps the policy
 * obvious to callers.
 *
 * @param {string} file file path (absolute or relative to `cwd`)
 * @param {string|Buffer|Uint8Array} data
 * @param {{mode?: number}} [options]
 * @returns {string} the resolved absolute file path
 */
export function writePrivateFileAtomic(file, data, { mode = PRIVATE_FILE_MODE } = {}) {
  assertPath(file, 'file path')
  const target = resolve(file)
  if (lstatOrUndefined(target)?.isSymbolicLink()) throw symlinkRefusal(target)
  const directory = ensurePrivateDir(dirname(target))
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd
  try {
    fd = openPrivateFile(tmp, { exclusive: true })
    writePrivateFd(fd, data, mode)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, target)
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
  // The renamed file is ours; tighten() still lstat-checks, so it can never be
  // applied through a link (the directory is 0700, only the owner can race).
  tighten(target, mode)
  fsyncDirectory(directory)
  return target
}
