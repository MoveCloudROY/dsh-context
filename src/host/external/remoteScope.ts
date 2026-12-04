import { isExternalSessionId, scopeExternalSessionId, unscopeExternalSessionId, type ExternalSessionMeta } from '../../shared/external'
import type { CanonicalEvent, DiscoveredExternalSession } from './types'

export function hostFieldsOf({ hostId, hostLabel }: Pick<ExternalSessionMeta, 'hostId' | 'hostLabel'>) {
  return {
    ...(hostId === undefined ? {} : { hostId }),
    ...(hostLabel === undefined ? {} : { hostLabel }),
  }
}

export function scopeMeta(meta: ExternalSessionMeta, hostId: string, hostLabel: string): ExternalSessionMeta {
  const { parentSession, ...rest } = meta
  return {
    ...rest,
    id: scopeExternalSessionId(meta.id, hostId),
    hostId,
    hostLabel,
    ...(isExternalSessionId(parentSession) ? { parentSession: scopeExternalSessionId(parentSession, hostId) } : {}),
  }
}

export function adapterSession(session: DiscoveredExternalSession): DiscoveredExternalSession {
  return session.meta.hostId === undefined ? session : {
    ref: session.ref,
    meta: { ...session.meta, id: unscopeExternalSessionId(session.meta.id) },
  }
}

export function scopeCatalog(event: CanonicalEvent, hostId: string | undefined): CanonicalEvent {
  if (hostId === undefined || event.type !== 'subagent/catalog') return event
  const data = event.data as Readonly<Record<string, CanonicalEvent['data']>> | null
  const childId = data?.childId
  return isExternalSessionId(childId) ? { ...event, data: { ...data, childId: scopeExternalSessionId(childId, hostId) } } : event
}
