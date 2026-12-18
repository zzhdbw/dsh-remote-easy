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
import { remotePathBase } from './paths.js'

const canonical = (p) => {
  try { return realpathSync(String(p)) } catch { return path.resolve(String(p || '')) }
}

/**
 * The old auto-generated title was `<server>-<remote basename>` (with an
 * optional `-2`, `-3`, ... duplicate suffix). Now that the server is a parent
 * row in the Workspace Tree, that prefix is redundant. Only the exact old
 * generated shape is shortened: user-renamed titles are left alone.
 *
 * @param {string} current - stored Workspace title.
 * @param {string} serverTitle - base server label used by the parent row.
 * @param {string} remotePath - remote directory from the mirror metadata.
 * @returns {string} the shortened title, or `current` when it is not ours.
 */
export function stripGeneratedServerPrefix(current, serverTitle, remotePath) {
  const title = String(current || '')
  const prefix = String(serverTitle || '') + '-'
  if (!serverTitle || !title.startsWith(prefix)) return title
  const rest = title.slice(prefix.length)
  let base = ''
  try { base = String(remotePathBase(remotePath) || '') } catch { /* not a parseable remote path */ }
  if (!base || !rest) return title
  if (rest === base) return rest
  if (rest.startsWith(base + '-') && /^\d+$/.test(rest.slice(base.length + 1))) return rest
  return title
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
 * Existing group records are never renamed or replaced (a user may have
 * renamed the group deliberately). A title collision gets the same numeric
 * suffix style as `registerMirroredWorkspace`. Child Workspace titles in the
 * exact old auto-generated `<server>-<remote basename>` shape lose that now
 * redundant server prefix; custom names stay untouched. Every failure is
 * isolated per server; this bookkeeping must never make a remote mirror
 * unavailable.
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
  const byPath = new Map()
  for (const row of rows) {
    if (row && typeof row.path === 'string') byPath.set(canonical(row.path), row)
  }
  const workspaceAt = async (candidatePath) => {
    const key = canonical(candidatePath)
    if (byPath.has(key)) return byPath.get(key)
    if (typeof registry.resolveByPath !== 'function') return undefined
    try {
      const row = await registry.resolveByPath(candidatePath)
      if (!row) return undefined
      if (typeof row.path === 'string') byPath.set(canonical(row.path), row)
      byPath.set(key, row)
      return row
    } catch {
      return undefined
    }
  }

  const created = []
  for (const candidate of candidates) {
    try {
      let group = await workspaceAt(candidate.path)
      const mirrorRows = []
      for (const mirror of candidate.mirrors) {
        const row = await workspaceAt(mirror)
        if (row) mirrorRows.push({ mirror, row })
      }
      if (!group) {
        if (mirrorRows.length < minWorkspaces) continue
        const taken = new Set(rows.map((row) => String((row && row.title) || '')))
        let title = candidate.title
        for (let n = 2; taken.has(title); n += 1) title = candidate.title + '-' + n
        group = await registry.create(candidate.path, title)
        if (!group || typeof group !== 'object') group = { path: candidate.path, title }
        rows.push(group)
        byPath.set(canonical(group.path || candidate.path), group)
        created.push({ path: candidate.path, title })
      }

      for (const { mirror, row } of mirrorRows) {
        if (typeof row.setTitle !== 'function') continue
        const meta = readMirrorMeta(mirror)
        if (!meta) continue
        const before = String(row.title || '')
        const after = stripGeneratedServerPrefix(before, candidate.title, meta.remotePath)
        if (after === before) continue
        await row.setTitle(after)
      }
    } catch (error) {
      try { log(error, candidate) } catch { /* logging never breaks grouping */ }
    }
  }
  return created
}
