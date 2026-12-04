import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { OverviewSourceFilter, OverviewSummary } from '../../shared/types'
import {
  EXTERNAL_SOURCES, readExternalCapabilities, SESSION_SOURCES, SOURCE_NAMES, type ExternalCapabilities,
} from '../externalSources'
import { fmt } from '../format'
import type { Translate } from '../i18n'

interface SourceFilterProps {
  summary: OverviewSummary | null
  source: OverviewSourceFilter
  onChange: (source: OverviewSourceFilter) => void
  host: string
  onHostChange: (host: string) => void
  t: Translate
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
        const status = remote?.status === 'syncing' ? t('external.hostSyncing')
          : remote?.status === 'offline' ? t('external.hostOffline') : undefined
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
            {label}
            {count !== undefined && <span className="lc-ov-chip-n">{fmt(count)}</span>}
          </button>
        )
      })}
    </div>
  )
}

const EMPTY_CAPABILITIES: ExternalCapabilities = { enabled: [], remotes: [] }

export function OverviewSources({ summary, source, onChange, host, onHostChange, t }: SourceFilterProps): ReactElement | null {
  const counts = summary?.sourceCounts
  const available = counts !== undefined
  const hasHostCounts = summary?.hostCounts !== undefined
  const hasHostLabels = summary?.hostLabels !== undefined
  const [capabilities, setCapabilities] = useState(EMPTY_CAPABILITIES)
  const { enabled, remotes } = available ? capabilities : EMPTY_CAPABILITIES
  const knownRemotes = remotes.length > 0 || hasHostCounts || hasHostLabels
  const inFlight = useRef<AbortController | null>(null)
  const refresh = useCallback(async (): Promise<void> => {
    if (inFlight.current !== null) return
    const controller = new AbortController()
    inFlight.current = controller
    const next = await readExternalCapabilities(controller.signal)
    if (controller.signal.aborted) return
    inFlight.current = null
    if (next !== null) setCapabilities(next)
  }, [])
  useEffect(() => {
    if (!available) {
      setCapabilities(EMPTY_CAPABILITIES)
      return
    }
    void refresh()
    return () => {
      inFlight.current?.abort()
      inFlight.current = null
    }
  }, [available, hasHostCounts, hasHostLabels, refresh])
  useEffect(() => {
    if (!available || !knownRemotes) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 30_000)
    return () => { clearInterval(timer) }
  }, [available, knownRemotes, refresh])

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
    </>
  )
}
