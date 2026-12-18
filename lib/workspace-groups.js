// Server folders for DSH's "Workspace Tree" grouping.
//
// DSH 0.3.0-rc.4 nests a Workspace only when another *registered* Workspace
// path is its canonical ancestor. Remote mirrors are stored as
// <mirror-root>/<server>/<remote-folder>, so without a Workspace at the server
// directory every mirror is a separate root row. Creating that parent
// Workspace lets DSH's own tree view group the same server's directories.
//
// Every server with at least one registered mirror Workspace gets a group,
// including a server with a single directory. Unregistered mirrors alone do
// not create one. The parent row is a normal DSH Workspace (there is no
// folder-only record type); it has no `.dsh-remote-meta.json`, so cleanup and
// remote routing never mistake it for a mirror.
import { readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { readMirrorMeta } from './mirror-paths.js'

const canonical = (p) => {
  try { return realpathSync(String(p)) } catch { return path.resolve(String(p || '')) }
}

/**
 * Find the immediate server directories below the mirror root that contain at
 * least one real mirror, together with their mirror paths and a display title.
 * Pure filesystem read: no SSH and no Workspace writes.
 *
 * @param {string} mirrorRoot - `$DSH_HOME/remote-workspaces`.
 * @param {(meta: object) => string} [titleForMeta] - maps a mirror's metadata
 *   to the preferred server title (usually the saved machine name).
 * @returns {Array<{path: string, title: string, mirrors: string[]}>}
 */
export function serverWorkspaceGroupCandidates(mirrorRoot, titleForMeta = () => '') {
  const out = []
  let hosts = []
  try { hosts = readdirSync(mirrorRoot, { withFileTypes: true }) } catch { return out }
  for (const host of hosts) {
    if (!host.isDirectory()) continue
    const hostPath = path.join(mirrorRoot, host.name)
    let entries = []
    try { entries = readdirSync(hostPath, { withFileTypes: true }) } catch { continue }
    const mirrors = []
    let firstMeta
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = path.join(hostPath, entry.name)
      const meta = readMirrorMeta(dir)
      if (!meta || !meta.host) continue
      mirrors.push(dir)
      if (!firstMeta) firstMeta = meta
    }
    if (!firstMeta) continue
    let title = ''
    try { title = String(titleForMeta(firstMeta) || '').trim() } catch { /* best-effort display label */ }
    title = title || String(firstMeta.alias || '').trim() || String(firstMeta.host || '').trim() || host.name
    out.push({ path: hostPath, title, mirrors })
  }
  return out
}

/**
 * Ensure each server with at least one registered remote Workspace has a
 * parent Workspace, so DSH's Workspace Tree view nests those directories.
 *
 * Existing records are never renamed or replaced (a user may have renamed the
 * group deliberately). A title collision gets the same numeric suffix style as
 * `registerMirroredWorkspace`. Every failure is isolated per server; this
 * bookkeeping must never make a remote mirror unavailable.
 *
 * @param {object} options
 * @param {string} options.mirrorRoot - `$DSH_HOME/remote-workspaces`.
 * @param {object} options.registry - host `ctx.workspaceRegistry`.
 * @param {(meta: object) => string} [options.titleForMeta] - server name lookup.
 * @param {(error: Error, candidate: object) => void} [options.log] - failure sink.
 * @param {number} [options.minWorkspaces=1] - require at least this many registered mirrors.
 * @returns {Promise<Array<{path: string, title: string}>>} newly created groups.
 */
export async function ensureServerWorkspaceGroups({
  mirrorRoot,
  registry,
  titleForMeta = () => '',
  log = () => {},
  minWorkspaces = 1,
} = {}) {
  if (!registry || typeof registry.create !== 'function' || typeof registry.list !== 'function') return []
  const candidates = serverWorkspaceGroupCandidates(mirrorRoot, titleForMeta)
  if (!candidates.length) return []

  let rows = []
  try { rows = await Promise.resolve(registry.list() || []) } catch { /* per-path checks may still work */ }
  const paths = new Set(rows.map((row) => row && typeof row.path === 'string' ? canonical(row.path) : '').filter(Boolean))
  const isRegistered = async (candidatePath) => {
    if (paths.has(canonical(candidatePath))) return true
    if (typeof registry.resolveByPath !== 'function') return false
    try {
      const row = await registry.resolveByPath(candidatePath)
      if (!row) return false
      if (typeof row.path === 'string') paths.add(canonical(row.path))
      return true
    } catch {
      return false
    }
  }

  const created = []
  for (const candidate of candidates) {
    try {
      if (await isRegistered(candidate.path)) continue
      let registeredMirrors = 0
      for (const mirror of candidate.mirrors) {
        if (await isRegistered(mirror)) registeredMirrors += 1
      }
      if (registeredMirrors < minWorkspaces) continue

      const taken = new Set(rows.map((row) => String((row && row.title) || '')))
      let title = candidate.title
      for (let n = 2; taken.has(title); n += 1) title = candidate.title + '-' + n
      const row = await registry.create(candidate.path, title)
      rows.push(row && typeof row === 'object' ? row : { path: candidate.path, title })
      paths.add(canonical(row && row.path ? row.path : candidate.path))
      created.push({ path: candidate.path, title })
    } catch (error) {
      try { log(error, candidate) } catch { /* logging never breaks grouping */ }
    }
  }
  return created
}
