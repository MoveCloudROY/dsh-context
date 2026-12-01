import { useEffect, useState, type ReactElement } from 'react'
import type { OverviewSourceFilter, OverviewSummary } from '../../shared/types'
import { EXTERNAL_SOURCES, readEnabledExternalSources, SESSION_SOURCES, SOURCE_NAMES } from '../externalSources'
import { fmt } from '../format'
import type { Translate } from '../i18n'

interface SourceFilterProps {
  summary: OverviewSummary | null
  source: OverviewSourceFilter
  onChange: (source: OverviewSourceFilter) => void
  t: Translate
}

export function OverviewSources({ summary, source, onChange, t }: SourceFilterProps): ReactElement | null {
  const counts = summary?.sourceCounts
  const available = counts !== undefined
  const [enabled, setEnabled] = useState<readonly string[]>([])
  useEffect(() => {
    if (!available) {
      setEnabled([])
      return
    }
    const controller = new AbortController()
    void readEnabledExternalSources(controller.signal).then((next) => {
      if (!controller.signal.aborted) setEnabled(next)
    })
    return () => { controller.abort() }
  }, [available])

  const include = (key: Exclude<OverviewSourceFilter, 'all'>): boolean =>
    key === source || (counts?.[key] ?? 0) > 0 || enabled.includes(key)
  if (source === 'all' && (!available || !EXTERNAL_SOURCES.some(include))) return null

  const sources: OverviewSourceFilter[] = ['all', ...SESSION_SOURCES.filter(key => key === 'dsh' || include(key))]
  return (
    <div className="lc-ext-filters" role="group" aria-label={t('external.source')}>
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
    </div>
  )
}
