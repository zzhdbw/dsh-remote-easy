// DSH's Workspace Tree view nests only registered Workspace paths. Remote
// mirrors live below <mirror-root>/<server>/<folder>, so a registered parent
// Workspace for the server directory is what merges the same server's folders
// into one tree group. These tests cover discovery, title selection, the
// "at least one registered directory" threshold, idempotence and isolation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  ensureServerWorkspaceGroups,
  serverWorkspaceGroupCandidates,
} from '../lib/workspace-groups.js'

function seedMirror(root, serverDir, name, meta) {
  const dir = path.join(root, serverDir, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, '.dsh-remote-meta.json'), JSON.stringify(meta))
  return dir
}

function fakeRegistry(rows = [], { pathlessList = false } = {}) {
  const workspaces = rows.map((row, i) => ({ workspaceId: `w-${i}`, ...row }))
  return {
    workspaces,
    creates: [],
    list: () => workspaces.map((w) => pathlessList ? { id: w.workspaceId, title: w.title } : { ...w }),
    async resolveByPath(target) {
      return workspaces.find((w) => w.path === target) || null
    },
    async create(workspacePath, title) {
      this.creates.push({ path: workspacePath, title })
      const row = { workspaceId: `w-new-${this.creates.length}`, path: workspacePath, title }
      workspaces.push(row)
      return row
    },
  }
}

const meta = (host, remotePath, extra = {}) => ({
  host, port: 22, username: 'dev', remotePath, ...extra,
})

test('serverWorkspaceGroupCandidates scans mirror folders and prefers the machine name', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-remote-groups-'))
  try {
    seedMirror(root, 'server-a', 'alpha', meta('10.0.0.1', '/srv/alpha'))
    seedMirror(root, 'server-a', 'beta', meta('10.0.0.1', '/srv/beta'))
    seedMirror(root, 'server-b', 'only', meta('10.0.0.2', '/srv/only', { alias: 'box-alias' }))
    mkdirSync(path.join(root, 'not-a-server', 'plain-folder'), { recursive: true })
    const names = { '10.0.0.1': 'GPU box', '10.0.0.2': '' }
    const found = serverWorkspaceGroupCandidates(root, (m) => names[m.host] || '')
      .sort((a, b) => a.path.localeCompare(b.path))
    assert.equal(found.length, 2, 'a plain directory without mirror metadata is not a group')
    assert.equal(found[0].title, 'GPU box')
    assert.deepEqual(found[0].mirrors.map((p) => path.basename(p)).sort(), ['alpha', 'beta'])
    assert.equal(found[1].title, 'box-alias', 'an unnamed machine falls back to its SSH alias')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ensureServerWorkspaceGroups includes one-workspace servers and is idempotent', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-remote-groups-'))
  try {
    const a1 = seedMirror(root, 'server-a', 'alpha', meta('10.0.0.1', '/srv/alpha'))
    const a2 = seedMirror(root, 'server-a', 'beta', meta('10.0.0.1', '/srv/beta'))
    const b1 = seedMirror(root, 'server-b', 'only', meta('10.0.0.2', '/srv/only'))
    seedMirror(root, 'server-c', 'unregistered-1', meta('10.0.0.3', '/srv/c1'))
    seedMirror(root, 'server-c', 'unregistered-2', meta('10.0.0.3', '/srv/c2'))
    const d1 = seedMirror(root, 'server-d', 'one', meta('10.0.0.4', '/srv/d1'))
    const d2 = seedMirror(root, 'server-d', 'two', meta('10.0.0.4', '/srv/d2'))
    const registry = fakeRegistry([
      { path: a1, title: 'GPU-alpha' }, { path: a2, title: 'GPU-beta' },
      { path: b1, title: 'Solo-only' },
      { path: d1, title: 'Own-one' }, { path: d2, title: 'Own-two' },
      { path: path.join(root, 'server-d'), title: 'My custom server folder' },
      { path: '/elsewhere/local', title: 'GPU' },
    ])
    const created = await ensureServerWorkspaceGroups({
      mirrorRoot: root,
      registry,
      titleForMeta: (m) => ({ '10.0.0.1': 'GPU', '10.0.0.2': 'Solo', '10.0.0.4': 'Already' })[m.host] || '',
    })
    assert.deepEqual(created.map((row) => path.basename(row.path)).sort(), ['server-a', 'server-b'])
    assert.equal(created.find((row) => path.basename(row.path) === 'server-a').title, 'GPU-2', 'a colliding title gets the normal numeric suffix')
    assert.equal((await registry.resolveByPath(path.join(root, 'server-b'))).title, 'Solo', 'one registered mirror is enough for a server folder')
    assert.equal(await registry.resolveByPath(path.join(root, 'server-c')), null, 'unregistered mirrors do not create a group')
    assert.equal((await registry.resolveByPath(path.join(root, 'server-d'))).title, 'My custom server folder', 'an existing parent Workspace is never renamed')

    const again = await ensureServerWorkspaceGroups({
      mirrorRoot: root,
      registry,
      titleForMeta: () => 'GPU',
    })
    assert.deepEqual(again, [], 'a second startup pass creates nothing')
    assert.equal(registry.creates.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('grouping works when registry.list omits paths and isolates a failed create', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-remote-groups-'))
  try {
    const a1 = seedMirror(root, 'server-a', 'alpha', meta('10.0.0.1', '/srv/alpha'))
    const a2 = seedMirror(root, 'server-a', 'beta', meta('10.0.0.1', '/srv/beta'))
    const b1 = seedMirror(root, 'server-b', 'one', meta('10.0.0.2', '/srv/one'))
    const b2 = seedMirror(root, 'server-b', 'two', meta('10.0.0.2', '/srv/two'))
    const registry = fakeRegistry([
      { path: a1, title: 'A-alpha' }, { path: a2, title: 'A-beta' },
      { path: b1, title: 'B-one' }, { path: b2, title: 'B-two' },
    ], { pathlessList: true })
    const realCreate = registry.create
    registry.create = async (workspacePath, title) => {
      if (workspacePath.endsWith('server-a')) throw new Error('injected create failure')
      return realCreate.call(registry, workspacePath, title)
    }
    const logged = []
    const created = await ensureServerWorkspaceGroups({
      mirrorRoot: root,
      registry,
      titleForMeta: (m) => m.host === '10.0.0.1' ? 'Server A' : 'Server B',
      log: (err) => logged.push(err.message),
    })
    assert.deepEqual(created.map((row) => path.basename(row.path)), ['server-b'], 'one failed server must not block another')
    assert.deepEqual(logged, ['injected create failure'])
    assert.equal((await registry.resolveByPath(path.join(root, 'server-b'))).title, 'Server B')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
