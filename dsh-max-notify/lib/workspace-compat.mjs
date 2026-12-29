/**
 * DSH workspace compatibility helpers.
 *
 * DSH 0.4 moved a Workspace's directory from `workspace.path` into its default
 * environment (`workspaceRegistry.environments.mainDirectory(id)`). A Session
 * created with `cwd` no longer joins the workspace; pass `workspaceId` instead.
 */

/**
 * Main directory of a workspace on 0.4+, or legacy `workspace.path` on 0.2/0.3.
 * @param {object | undefined} registry
 * @param {object | undefined} workspace
 * @returns {string | undefined}
 */
export function workspaceDirectory(registry, workspace) {
  try {
    const id = workspace?.defaultEnvironmentId
    const directory = id === undefined ? undefined : registry?.environments?.mainDirectory?.(id)
    if (typeof directory === 'string' && directory !== '') return directory
  } catch {
    // fall back to the legacy shape
  }
  return typeof workspace?.path === 'string' && workspace.path !== '' ? workspace.path : undefined
}

/**
 * Resolve the workspace whose main directory is `path`, when supported.
 * @param {object | undefined} registry
 * @param {string} path
 * @returns {Promise<string | undefined>}
 */
export async function workspaceIdForPath(registry, path) {
  if (typeof registry?.resolveByPath !== 'function') return undefined
  try {
    const workspace = await registry.resolveByPath(path)
    return typeof workspace?.id === 'string' && workspace.id !== '' ? workspace.id : undefined
  } catch {
    return undefined
  }
}
