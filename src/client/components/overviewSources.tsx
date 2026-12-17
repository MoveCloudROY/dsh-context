import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { RemoteHostSummary } from '../../shared/external'
import type { OverviewSourceFilter, OverviewSummary } from '../../shared/types'
import {
  EXTERNAL_SOURCES, readExternalCapabilities, SESSION_SOURCES, SOURCE_NAMES, type ExternalCapabilities,
} from '../externalSources'
import { fmt } from '../format'
import type { Translate } from '../i18n'
import { invalidate } from '../invalidation'

interface SourceFilterProps {
  summary: OverviewSummary | null
  source: OverviewSourceFilter
  onChange: (source: OverviewSourceFilter) => void
  host: string
  onHostChange: (host: string) => void
  remoteConfigKey?: string
  t: Translate
}

const PROGRESS_INVALIDATE_MS = 15_000
const FAST_POLL_MS = 2_500
const IDLE_POLL_MS = 120_000

function remoteStateKey(remotes: readonly RemoteHostSummary[]): string {
  return remotes
    .map(remote => `${remote.hostId}:${remote.status}:${remote.lastSyncAt ?? ''}`)
    .join('|')
}

function remoteProgressKey(remotes: readonly RemoteHostSummary[]): string {
  return remotes
    .map(remote => `${remote.hostId}:${remote.syncedFiles ?? 0}`)
    .join('|')
}

function isActiveStatus(status: RemoteHostSummary['status']): boolean {
  return status === 'syncing' || status === 'idle'
}

function syncMessageOf(remote: RemoteHostSummary, count: number | undefined, t: Translate): string {
  if (isActiveStatus(remote.status)) {
    const total = remote.totalFiles ?? 0
    const synced = remote.syncedFiles ?? 0
    if (remote.phase === 'metadata' && total > 0) {
      return t('external.syncMetadata', { host: remote.label, n: fmt(synced), total: fmt(total) })
    }
    if (remote.phase === 'transcripts' && total > 0) {
      return t('external.syncTranscripts', { host: remote.label, n: fmt(synced), total: fmt(total) })
    }
    if (remote.phase === 'listing') return t('external.syncListing', { host: remote.label })
    return t('external.syncConnecting', { host: remote.label })
  }
  if ((count ?? 0) > 0 || remote.lastSyncAt !== undefined) {
    return `${remote.label} · ${t('external.hostOffline')}`
  }
  return t('external.hostOfflineEmpty', { host: remote.label })
}

function RemoteSyncStrip({
  remotes, host, counts, onRetry, t,
}: {
  remotes: readonly RemoteHostSummary[]
  host: string
  counts: OverviewSummary['hostCounts']
  onRetry: (hostId: string) => void
  t: Translate
}): ReactElement | null {
  const shown = remotes.filter(remote => isActiveStatus(remote.status) || (remote.status === 'offline' && (host === 'all' || host === remote.hostId)))
  if (shown.length === 0) return null
  return (
    <div className="lc-ext-sync-strip" role="status" aria-live="polite">
      {shown.map((remote) => {
        const active = isActiveStatus(remote.status)
        const state = active ? 'syncing' : 'offline'
        const count = counts !== undefined && Object.hasOwn(counts, remote.hostId) ? counts[remote.hostId] : undefined
        const total = remote.totalFiles ?? 0
        const synced = remote.syncedFiles ?? 0
        const determinate = active && total > 0
        const pct = determinate ? Math.min(100, Math.round((synced / total) * 100)) : 0
        return (
          <div key={remote.hostId} className={`lc-ext-sync-row lc-ext-sync-row-${state}`}>
            <span className={`lc-ext-host-dot lc-ext-host-dot-${state}`} aria-hidden="true" />
            <span className="lc-ext-sync-text">{syncMessageOf(remote, count, t)}</span>
            {active && (
              <span className="lc-ext-sync-bar" aria-hidden="true">
                <span
                  className={'lc-ext-sync-fill' + (determinate ? '' : ' lc-ext-sync-fill-indet')}
                  style={determinate ? { width: `${pct}%` } : undefined}
                />
              </span>
            )}
            {remote.status === 'offline' && (
              <button type="button" className="lc-ext-sync-retry" onClick={() => { onRetry(remote.hostId) }}>
                {t('error.retry')}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

function HostFilters({ summary, host, remotes, onHostChange, t }: Pick<SourceFilterProps, 'summary' | 'host' | 'onHostChange' | 't'> &
  Pick<ExternalCapabilities, 'remotes'>): ReactElement | null {
  const counts = summary?.hostCounts
  const labels = new Map(Object.entries(summary?.hostLabels ?? {}))
  const configured = new Map(remotes.map(remote => [remote.hostId, remote]))
  const hosts = new Set(['all', 'local', ...configured.keys(), ...Object.keys(counts ?? {}), ...labels.keys(), host])
  if (hosts.size === 2 && host === 'all') return null
  return (
    <div className="lc-ext-hosts" role="group" aria-label={t('external.host')}>
      {[...hosts].map((key) => {
        const remote = configured.get(key)
        const label = key === 'all' ? t('external.hostAll')
          : key === 'local' ? t('external.hostLocal') : labels.get(key) ?? remote?.label ?? key
        const count = key === 'all' || counts === undefined ? undefined : Object.hasOwn(counts, key) ? counts[key] : 0
        const dot = remote === undefined ? undefined
          : isActiveStatus(remote.status) ? 'syncing' : remote.status === 'offline' ? 'offline' : undefined
        const status = dot === 'syncing' ? t('external.hostSyncing')
          : dot === 'offline' ? t('external.hostOffline') : undefined
        return (
          <button
            type="button"
            key={key}
            className={'lc-ov-chip' + (key === host ? ' lc-ov-chip-on' : '')}
            aria-label={[label, count].join(' ').trim()}
            aria-description={status}
            aria-pressed={key === host}
            title={status}
            onClick={() => { onHostChange(key) }}
          >
            {dot !== undefined && (
              <span className={`lc-ext-host-dot lc-ext-host-dot-${dot}`} aria-hidden="true" />
            )}
            {label}
            {count !== undefined && <span className="lc-ov-chip-n">{fmt(count)}</span>}
          </button>
        )
      })}
    </div>
  )
}

const EMPTY_CAPABILITIES: ExternalCapabilities = { enabled: [], remotes: [] }

export function OverviewSources({
  summary, source, onChange, host, onHostChange, remoteConfigKey, t,
}: SourceFilterProps): ReactElement | null {
  const counts = summary?.sourceCounts
  const available = counts !== undefined
  const hasHostCounts = summary?.hostCounts !== undefined
  const hasHostLabels = summary?.hostLabels !== undefined
  const [capabilities, setCapabilities] = useState(EMPTY_CAPABILITIES)
  const [followUp, setFollowUp] = useState(0)
  const { enabled, remotes } = available ? capabilities : EMPTY_CAPABILITIES
  const syncing = remotes.some(remote => isActiveStatus(remote.status))
  const hasRemoteConfig = remoteConfigKey !== undefined && remoteConfigKey !== '' && remoteConfigKey !== '|off'
  const knownRemotes = remotes.length > 0 || hasHostCounts || hasHostLabels
  const fast = syncing || followUp > 0
  const inFlight = useRef<AbortController | null>(null)
  const lastRemoteState = useRef('')
  const lastRemoteProgress = useRef('')
  const lastInvalidateAt = useRef(0)
  const refresh = useCallback(async (syncHost?: string): Promise<void> => {
    if (inFlight.current !== null && syncHost === undefined) return
    inFlight.current?.abort()
    const controller = new AbortController()
    inFlight.current = controller
    const next = await readExternalCapabilities(controller.signal, syncHost)
    if (controller.signal.aborted) return
    inFlight.current = null
    if (next === null) return
    setCapabilities(next)
    if (syncHost !== undefined) {
      const target = next.remotes.find(remote => remote.hostId === syncHost)
      setFollowUp(target?.status === 'offline' ? 2 : 0)
    } else {
      setFollowUp(n => Math.max(0, n - 1))
    }
    const nextState = remoteStateKey(next.remotes)
    const nextProgress = remoteProgressKey(next.remotes)
    if (lastRemoteState.current !== '') {
      const now = Date.now()
      const stateChanged = nextState !== lastRemoteState.current
      const progressDue = nextProgress !== lastRemoteProgress.current && now - lastInvalidateAt.current >= PROGRESS_INVALIDATE_MS
      if (stateChanged || progressDue) {
        invalidate('overview')
        invalidate('heads')
        lastInvalidateAt.current = now
        lastRemoteProgress.current = nextProgress
      }
    } else {
      lastRemoteProgress.current = nextProgress
    }
    lastRemoteState.current = nextState
  }, [])
  useEffect(() => {
    if (!available) {
      setCapabilities(EMPTY_CAPABILITIES)
      setFollowUp(0)
      lastRemoteState.current = ''
      lastRemoteProgress.current = ''
      lastInvalidateAt.current = 0
      return
    }
    setFollowUp(hasRemoteConfig ? 2 : 0)
    void refresh()
    return () => {
      inFlight.current?.abort()
      inFlight.current = null
    }
  }, [available, hasHostCounts, hasHostLabels, hasRemoteConfig, remoteConfigKey, refresh])
  useEffect(() => {
    if (!available || (!knownRemotes && !fast)) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, fast ? FAST_POLL_MS : IDLE_POLL_MS)
    return () => { clearInterval(timer) }
  }, [available, knownRemotes, fast, refresh])

  const include = (key: Exclude<OverviewSourceFilter, 'all'>): boolean =>
    key === source || (counts?.[key] ?? 0) > 0 || enabled.includes(key)
  const showSources = source !== 'all' || (available && EXTERNAL_SOURCES.some(include))

  const sources: OverviewSourceFilter[] = ['all', ...SESSION_SOURCES.filter(key => key === 'dsh' || include(key))]
  return (
    <>
      {showSources && <div className="lc-ext-filters" role="group" aria-label={t('external.source')}>
        {sources.map((key) => {
          const name = key === 'all' ? t('ov.group.all') : SOURCE_NAMES[key]
          const count = key === 'all'
            ? summary?.sourceAllCount ?? (source === 'all' ? summary?.sessions : undefined)
            : counts?.[key] ?? (available ? 0 : undefined)
          return (
            <button
              type="button"
              key={key}
              className={'lc-ov-chip' + (key === source ? ' lc-ov-chip-on' : '')}
              aria-label={[name, count].join(' ').trim()}
              aria-pressed={key === source}
              onClick={() => { onChange(key) }}
            >
              {name}
              {count !== undefined && <span className="lc-ov-chip-n">{fmt(count)}</span>}
            </button>
          )
        })}
      </div>}
      <HostFilters summary={summary} host={host} remotes={remotes} onHostChange={onHostChange} t={t} />
      <RemoteSyncStrip remotes={remotes} host={host} counts={summary?.hostCounts} onRetry={(hostId) => { void refresh(hostId) }} t={t} />
    </>
  )
}
