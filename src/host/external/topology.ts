import { createHash } from 'node:crypto'
import { isExternalSessionId, parseExternalSessionId, type ExternalSessionMeta, type HarnessKind } from '../../shared/external'
import type { HeaderFacts, HostSession } from '../overviewCorpus'
import { asRecord } from '../record'
import type { FleetFamilyRow } from '../../shared/types'
import type { DiscoveredExternalSession, OrchestratorSnapshot } from './types'

export interface PaseoOverlay {
  title?: string
  projectRoot?: string
  parentSession?: string
}

interface Delegation {
  version: 3
  childId: string
  childCreatedAt: number
  dispatchedAt: number
  mode: 'external'
  name: string
  label: string
  provider?: string
  model?: string
}

export interface ExternalTopology {
  overlays: ReadonlyMap<string, PaseoOverlay>
  stubs: ReadonlyMap<string, DiscoveredExternalSession>
  familyOf(sessionId: string): FleetFamilyRow[] | undefined
  delegationsOf(parentId: string): readonly Delegation[]
}

function nativeKey(harness: HarnessKind, id: string): string {
  return `${harness}:${id}`
}

export function mergeTopology(
  external: readonly DiscoveredExternalSession[],
  snapshot: OrchestratorSnapshot | undefined,
  native: readonly HeaderFacts[],
): ExternalTopology {
  const overlays = new Map<string, PaseoOverlay>()
  const stubs = new Map<string, DiscoveredExternalSession>()
  const delegations = new Map<string, Delegation[]>()
  if (snapshot !== undefined) {
    const targets = new Map<string, Pick<ExternalSessionMeta, 'createdAt' | 'parentSession'> & { id: string }>()
    const parents = new Map<string, string>()
    for (const { meta } of external) {
      const parsed = parseExternalSessionId(meta.id)
      if (parsed === null || parsed.source === 'paseo') continue
      targets.set(nativeKey(parsed.source, parsed.nativeId), meta)
      if (meta.parentSession !== undefined && meta.origin === 'subagent') parents.set(meta.id, meta.parentSession)
    }
    for (const meta of native) {
      targets.set(nativeKey('dsh', meta.id), meta)
      if (meta.parentSession !== undefined && meta.origin === 'subagent') parents.set(meta.id, meta.parentSession)
    }
    const projects = new Map(snapshot.projects.map(project => [project.id, project.root]))
    const workspaces = new Map(snapshot.workspaces.map(workspace => [
      workspace.id, workspace.mainRepoRoot ?? projects.get(workspace.projectId),
    ]))
    const nodes = new Map(snapshot.nodes.map((node) => {
      const ref = node.targetRef
      const target = ref === undefined ? undefined : targets.get(nativeKey(ref.harness, ref.nativeSessionId))
      const id = target?.id ?? node.session.id
      const createdAt = target?.createdAt ?? node.session.createdAt
      const overlay = overlays.get(id) ?? {}
      overlay.title ??= node.session.title
      overlay.projectRoot ??= workspaces.get(node.workspaceId ?? '')
      overlays.set(id, overlay)
      if (target === undefined) {
        stubs.set(id, { ref: node.id, meta: { ...node.session, fidelity: 'metadata-only', cotFidelity: 'none' } })
      }
      return [node.id, { node, id, createdAt }]
    }))
    const linked = new Set<string>()
    for (const edge of snapshot.edges) {
      const parent = nodes.get(edge.parentId)
      const child = nodes.get(edge.childId)
      if (parent === undefined || child === undefined || linked.has(child.id)) continue
      const known = parents.get(child.id)
      if (known !== undefined && known !== parent.id) continue
      let ancestor: string | undefined = parent.id
      const visited = new Set([child.id])
      while (ancestor !== undefined && !visited.has(ancestor)) {
        visited.add(ancestor)
        ancestor = parents.get(ancestor)
      }
      if (ancestor !== undefined) continue
      const list = delegations.get(parent.id) ?? []
      linked.add(child.id)
      parents.set(child.id, parent.id)
      const overlay = overlays.get(child.id) as PaseoOverlay
      overlay.parentSession = parent.id
      const { node } = child
      const name = node.session.title ?? node.id
      list.push({
        version: 3,
        childId: child.id,
        childCreatedAt: child.createdAt,
        dispatchedAt: edge.dispatchedAt ?? child.createdAt,
        mode: 'external',
        name,
        label: name,
        ...(node.provider === undefined ? {} : { provider: node.provider }),
        ...(node.model === undefined ? {} : { model: node.model }),
      })
      delegations.set(parent.id, list)
    }
  }
  const rows = new Map<string, FleetFamilyRow>()
  const children = new Map<string, FleetFamilyRow[]>()
  const addRow = (row: FleetFamilyRow): void => {
    const overlay = overlays.get(row.id)
    if (overlay !== undefined) {
      row.orchestrator = 'paseo'
      if (row.title === undefined && overlay.title !== undefined) row.title = overlay.title
      if (overlay.parentSession !== undefined) row.parentId = overlay.parentSession
    }
    rows.set(row.id, row)
    if (row.parentId === undefined) return
    const siblings = children.get(row.parentId) ?? []
    siblings.push(row)
    children.set(row.parentId, siblings)
  }
  const addExternal = ({ meta }: DiscoveredExternalSession): void => {
    addRow({
      id: meta.id,
      updatedAt: meta.updatedAt,
      fidelity: meta.fidelity,
      cotFidelity: meta.cotFidelity,
      ...(meta.title === undefined ? {} : { title: meta.title }),
      ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
      ...(meta.origin === 'subagent' && meta.parentSession !== undefined ? { parentId: meta.parentSession } : {}),
    })
  }
  external.forEach(addExternal)
  stubs.forEach(addExternal)
  for (const meta of native) {
    addRow({
      id: meta.id,
      updatedAt: meta.createdAt,
      ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
      ...(meta.origin === 'subagent' && meta.parentSession !== undefined ? { parentId: meta.parentSession } : {}),
    })
  }
  for (const [id, row] of rows) {
    if (row.parentId === undefined && !children.has(id)) rows.delete(id)
  }
  const familyOf = (sessionId: string): FleetFamilyRow[] | undefined => {
    const first = rows.get(sessionId)
    if (first === undefined) return undefined
    let root = first
    const ancestors = new Set([root.id])
    while (root.parentId !== undefined && !ancestors.has(root.parentId)) {
      const parent = rows.get(root.parentId)
      if (parent === undefined) break
      root = parent
      ancestors.add(root.id)
    }
    const family = [root]
    const seen = new Set([root.id])
    for (const row of family) {
      for (const child of children.get(row.id) ?? []) {
        if (seen.has(child.id)) continue
        family.push(child)
        seen.add(child.id)
      }
    }
    return family.some(row => isExternalSessionId(row.id)) ? family : undefined
  }
  return { overlays, stubs, familyOf, delegationsOf: id => delegations.get(id) ?? [] }
}

export function overlaySession(session: HostSession, overlay: PaseoOverlay): HostSession {
  return {
    ...session,
    title: session.explicitTitle ?? overlay.title ?? session.title,
    orchestrator: 'paseo',
    ...(overlay.projectRoot === undefined ? {} : { projectRoot: overlay.projectRoot }),
    ...(overlay.parentSession === undefined ? {} : { parentSession: overlay.parentSession, origin: 'subagent' }),
  }
}

interface SyntheticEvent {
  type: string
  seq: number
  time: number
  data: { [key: string]: string | number }
}

export function appendDelegations<T extends { events: readonly unknown[]; revision?: string; inheritedEventCount?: number }>(
  observation: T,
  delegations: readonly Delegation[],
): Omit<T, 'events'> & { events: readonly (T['events'][number] | SyntheticEvent)[] } {
  if (delegations.length === 0) return observation
  const existing = new Set<string>()
  const inherited = observation.inheritedEventCount ?? 0
  let seq = inherited - 1
  for (const raw of observation.events) {
    const event = asRecord(raw)
    if (typeof event?.seq !== 'number' || !Number.isFinite(event.seq)) continue
    seq = Math.max(seq, event.seq)
    if (event.type !== 'subagent/catalog' || event.seq < inherited) continue
    const id = asRecord(event.data)?.childId
    if (typeof id === 'string') existing.add(id)
  }
  const extra: SyntheticEvent[] = []
  for (const data of delegations) {
    if (existing.has(data.childId)) continue
    extra.push({ type: 'subagent/catalog', seq: ++seq, time: data.dispatchedAt, data: { ...data } })
  }
  if (extra.length === 0) return observation
  const revision = observation.revision === undefined
    ? undefined
    : createHash('sha256').update(JSON.stringify([observation.revision, extra])).digest('hex')
  const dispose = (observation as { [Symbol.dispose]?: () => void })[Symbol.dispose]
  return {
    ...observation,
    source: 'cold',
    ...(revision === undefined ? {} : { revision }),
    events: [...observation.events, ...extra],
    cursor: seq,
    ...(dispose === undefined ? {} : { [Symbol.dispose]: () => { dispose.call(observation) } }),
  }
}
