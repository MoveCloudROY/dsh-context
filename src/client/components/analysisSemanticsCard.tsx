import { useMemo, useState, type ReactElement } from 'react'
import type { CotAnalysis, SemanticAiResponse, SemanticsAnalysis } from '../../shared/analysis'
import {
  loadSavedRules, projectAiSemantics, projectPresetSemantics, projectRuleSemantics,
  RULE_PALETTE, saveRules, type SemanticLensMode, type SemanticRuleBucket,
} from '../analysisModel'
import { fmt, fmtBytes, fmtShare } from '../format'
import type { Translate } from '../i18n'

interface AnalysisSemanticsCardProps {
  semantics: SemanticsAnalysis
  cot: CotAnalysis | undefined
  t: Translate
  selectedInteraction: number | null
  onSelectInteraction: (index: number | null) => void
  onPickStep: (seq: number) => void
  ai: {
    data: SemanticAiResponse | null
    loading: boolean
    error: boolean
    run: (prompt: string, force?: boolean) => void
    clear: () => void
  }
}

export function AnalysisSemanticsCard({
  semantics, cot, t, selectedInteraction, onSelectInteraction, onPickStep, ai,
}: AnalysisSemanticsCardProps): ReactElement {
  const [lens, setLens] = useState<SemanticLensMode>('preset')
  const [groupMode, setGroupMode] = useState<'interaction' | 'intent'>('interaction')
  const [rules, setRules] = useState<SemanticRuleBucket[]>(() => loadSavedRules())
  const [ruleLabel, setRuleLabel] = useState('')
  const [ruleMatch, setRuleMatch] = useState('')
  const [aiPrompt, setAiPrompt] = useState('')
  const [hoveredSeq, setHoveredSeq] = useState<number | null>(null)

  const projection = useMemo(() => {
    if (lens === 'rules') return projectRuleSemantics(semantics, rules, t)
    if (lens === 'ai' && ai.data !== null && ai.data.status === 'ok') return projectAiSemantics(semantics, ai.data, t)
    return projectPresetSemantics(semantics, t)
  }, [lens, semantics, rules, ai.data, t])

  const addRule = (): void => {
    const label = ruleLabel.trim()
    const match = ruleMatch.trim()
    if (label === '' || match === '' || rules.length >= 8) return
    const next: SemanticRuleBucket[] = [
      ...rules,
      { id: `r-${Date.now()}-${rules.length}`, label: label.slice(0, 28), match: match.slice(0, 120), color: RULE_PALETTE[rules.length % RULE_PALETTE.length] },
    ]
    setRules(next)
    saveRules(next)
    setRuleLabel('')
    setRuleMatch('')
  }

  const removeRule = (id: string): void => {
    const next = rules.filter(r => r.id !== id)
    setRules(next)
    saveRules(next)
  }

  const maxStepMetric = useMemo(() => {
    let max = 1
    for (const s of projection.steps) {
      const val = s.reasoningTokens > 0 ? s.reasoningTokens : s.tokens
      if (val > max) max = val
    }
    return max
  }, [projection.steps])

  const hoveredStep = hoveredSeq === null ? undefined : projection.steps.find(step => step.seq === hoveredSeq)

  const brackets = useMemo(() => {
    const out: { index: number; start: number; count: number; label: string }[] = []
    for (let i = 0; i < projection.steps.length; i++) {
      const idx = projection.steps[i].interactionIndex
      const prev = out.at(-1)
      if (prev !== undefined && prev.index === idx) {
        prev.count++
      } else {
        out.push({ index: idx, start: i, count: 1, label: `#${idx}` })
      }
    }
    return out
  }, [projection.steps])

  const compactionIndexSet = useMemo(() => {
    const set = new Set<number>()
    for (const compSeq of semantics.compactions) {
      const pos = projection.steps.findIndex(s => s.seq >= compSeq)
      if (pos >= 0) set.add(pos)
    }
    return set
  }, [semantics.compactions, projection.steps])

  const okAi = ai.data?.status === 'ok' ? ai.data : null
  const aiPresets = [
    t('analysis.sem.aiPreset.stage'),
    t('analysis.sem.aiPreset.rework'),
  ]

  return (
    <section className="lc-card lc-analysis-card lc-an-full" data-analysis-part="semantics">
      <div className="lc-an-card-head">
        <div>
          <h2>{t('analysis.p1.title')}</h2>
          {cot !== undefined && (
            <span className={`lc-analysis-badge lc-analysis-fidelity-${cot.cotFidelity}`}>
              {t(`analysis.fidelity.${cot.cotFidelity}`)}
            </span>
          )}
        </div>
        <div className="lc-an-controls">
          <div className="lc-gran" role="group" aria-label={t('analysis.sem.lensLabel')}>
            {(['preset', 'rules', 'ai'] as const).map(mode => (
              <button key={mode} type="button"
                className={'lc-gran-btn' + (lens === mode ? ' lc-gran-on' : '')}
                aria-pressed={lens === mode}
                onClick={() => { setLens(mode) }}>
                {t(`analysis.sem.lens.${mode}`)}
              </button>
            ))}
          </div>
          <div className="lc-gran" role="group" aria-label={t('analysis.sem.groupLabel')}>
            <button type="button" className={'lc-gran-btn' + (groupMode === 'interaction' ? ' lc-gran-on' : '')}
              aria-pressed={groupMode === 'interaction'} onClick={() => { setGroupMode('interaction') }}>
              {t('analysis.sem.byInteraction')}
            </button>
            <button type="button" className={'lc-gran-btn' + (groupMode === 'intent' ? ' lc-gran-on' : '')}
              aria-pressed={groupMode === 'intent'} onClick={() => { setGroupMode('intent') }}>
              {t('analysis.sem.byIntent')}
            </button>
          </div>
        </div>
      </div>

      {lens === 'rules' && (
        <div className="lc-an-lens-bar" data-testid="semantic-rules-bar">
          <div className="lc-an-rule-chips">
            {rules.length === 0 && <span className="lc-analysis-detail">{t('analysis.sem.rulesEmpty')}</span>}
            {rules.map(rule => (
              <span key={rule.id} className="lc-an-rule-chip" style={{ borderColor: rule.color }}>
                <span className="lc-an-dot" style={{ background: rule.color }} />
                <strong>{rule.label}</strong>
                <span className="lc-analysis-detail">{rule.match}</span>
                <button type="button" className="lc-an-chip-x" aria-label={t('analysis.sem.removeRule')}
                  onClick={() => { removeRule(rule.id) }}>×</button>
              </span>
            ))}
          </div>
          <form className="lc-an-rule-form" onSubmit={(e) => { e.preventDefault(); addRule() }}>
            <input type="text" className="lc-an-input lc-an-input-sm" value={ruleLabel} maxLength={28}
              placeholder={t('analysis.sem.ruleNamePh')} aria-label={t('analysis.sem.ruleNamePh')}
              onChange={(e) => { setRuleLabel(e.target.value) }} />
            <input type="text" className="lc-an-input" value={ruleMatch} maxLength={120}
              placeholder={t('analysis.sem.ruleMatchPh')} aria-label={t('analysis.sem.ruleMatchPh')}
              onChange={(e) => { setRuleMatch(e.target.value) }} />
            <button type="submit" className="lc-analysis-action" disabled={ruleLabel.trim() === '' || ruleMatch.trim() === '' || rules.length >= 8}>
              + {t('analysis.sem.addRule')}
            </button>
          </form>
        </div>
      )}

      {lens === 'ai' && (
        <div className="lc-an-lens-bar" data-testid="semantic-ai-bar">
          <form className="lc-an-ai-form" onSubmit={(e) => { e.preventDefault(); ai.run(aiPrompt) }}>
            <input type="text" className="lc-an-input" value={aiPrompt} maxLength={400}
              placeholder={t('analysis.sem.aiPromptPh')} aria-label={t('analysis.sem.aiPromptPh')}
              onChange={(e) => { setAiPrompt(e.target.value) }} />
            <button type="submit" className="lc-analysis-action lc-an-btn-primary"
              disabled={ai.loading || aiPrompt.trim() === ''}>
              {ai.loading ? t('analysis.sem.aiRunning') : t('analysis.sem.aiRun')}
            </button>
            {okAi !== null && (
              <button type="button" className="lc-analysis-action"
                onClick={() => { ai.run(aiPrompt.trim() === '' ? okAi.prompt : aiPrompt, true) }}
                disabled={ai.loading}>
                {t('analysis.sem.aiRefresh')}
              </button>
            )}
          </form>
          <div className="lc-an-ai-meta">
            <div className="lc-an-ai-presets">
              {aiPresets.map(preset => (
                <button key={preset} type="button" className="lc-an-preset-chip" onClick={() => { setAiPrompt(preset) }}>
                  {preset}
                </button>
              ))}
            </div>
            <span className="lc-analysis-detail">
              {t('analysis.sem.aiDigest', { bytes: fmtBytes(semantics.digestBytes) })}
              {ai.data?.status === 'ok' && ai.data.model !== undefined
                ? ` · ${ai.data.model}${ai.data.cached ? ` (${t('analysis.sem.aiCached')})` : ''}`
                : ''}
            </span>
          </div>
          {ai.error && <p className="lc-an-ai-notice lc-an-tone-bad" role="alert">{t('analysis.sem.aiError')}</p>}
          {!ai.error && ai.data?.status === 'no-model' && (
            <p className="lc-an-ai-notice lc-an-tone-warn" role="status">{t('analysis.sem.aiNoModel')}</p>
          )}
          {!ai.error && ai.data?.status === 'parse-failed' && (
            <p className="lc-an-ai-notice lc-an-tone-warn" role="status">{t('analysis.sem.aiParseFailed')}</p>
          )}
          {!ai.error && ai.data?.status === 'llm-error' && (
            <p className="lc-an-ai-notice lc-an-tone-bad" role="alert">
              {t('analysis.sem.aiLlmError', { msg: ai.data.error ?? '' })}
            </p>
          )}
        </div>
      )}

      {semantics.stepCount === 0 ? (
        <p className="lc-analysis-note">{t('analysis.empty')}</p>
      ) : (
        <div className="lc-an-p1-grid">
          <div className="lc-an-p1-left">
            <div className="lc-an-stack-bar" role="img" aria-label={t('analysis.p1.title')}>
              {projection.categories.filter(c => c.share > 0).map(cat => (
                <span key={cat.id} className="lc-an-stack-seg"
                  style={{ width: `${Math.max(2, cat.share * 100)}%`, background: cat.color }}
                  title={`${cat.label}: ${fmtShare(cat.share, 1)}`} />
              ))}
            </div>
            <div className="lc-an-legend">
              {projection.categories.map(cat => (
                <span key={cat.id} className="lc-an-legend-item">
                  <span className="lc-an-dot" style={{ background: cat.color }} />
                  <span>{cat.label}</span>
                  <strong>{fmtShare(cat.share, 0)}</strong>
                </span>
              ))}
            </div>

            {groupMode === 'interaction' ? (
              <div className="lc-an-inter-wrap">
                <div className="lc-an-subhead">
                  <h3>{t('analysis.sem.interactionsTitle')}</h3>
                  {selectedInteraction !== null && (
                    <button type="button" className="lc-an-link-btn" onClick={() => { onSelectInteraction(null) }}>
                      {t('analysis.sem.clearFilter')}
                    </button>
                  )}
                </div>
                <ul className="lc-an-inter-list">
                  {projection.interactions.map((item) => {
                    const active = selectedInteraction === item.index
                    return (
                      <li key={item.index}>
                        <button type="button"
                          className={'lc-an-inter-row' + (active ? ' lc-an-inter-active' : '')}
                          style={active ? { borderLeftColor: item.color } : undefined}
                          aria-pressed={active}
                          onClick={() => { onSelectInteraction(active ? null : item.index) }}>
                          <div className="lc-an-inter-top">
                            <span className="lc-an-inter-title">#{item.index} {item.prompt}</span>
                            <span className="lc-analysis-badge" style={{ color: item.color }}>{item.intent}</span>
                          </div>
                          <div className="lc-an-inter-bar-row">
                            <span className="lc-an-mini-track">
                              <span className="lc-an-mini-fill" style={{ width: `${Math.max(2, item.share * 100)}%`, background: item.color }} />
                            </span>
                            <strong className="lc-an-num">{fmtShare(item.share, 0)}</strong>
                          </div>
                          <div className="lc-analysis-detail">
                            {t('analysis.sem.interMeta', {
                              cot: fmt(item.reasoningTokens),
                              start: item.startSeq,
                              end: item.endSeq,
                              steps: fmt(item.steps),
                            })}
                            {item.reason !== undefined ? ` · ${item.reason}` : ''}
                          </div>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : (
              <ul className="lc-an-inter-list">
                {projection.categories.map(cat => (
                  <li key={cat.id} className="lc-an-cat-row">
                    <div className="lc-an-inter-top">
                      <span><span className="lc-an-dot" style={{ background: cat.color }} /> <strong>{cat.label}</strong></span>
                      <strong className="lc-an-num">{fmtShare(cat.share, 1)}</strong>
                    </div>
                    <div className="lc-an-inter-bar-row">
                      <span className="lc-an-mini-track">
                        <span className="lc-an-mini-fill" style={{ width: `${Math.max(2, cat.share * 100)}%`, background: cat.color }} />
                      </span>
                    </div>
                    <div className="lc-analysis-detail">
                      {t('analysis.sem.catMeta', {
                        tok: fmt(cat.tokens),
                        cot: fmt(cat.reasoningTokens),
                        steps: fmt(cat.steps),
                      })}
                      {cat.description !== undefined ? ` · ${cat.description}` : ''}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="lc-an-p1-right">
            <div className="lc-an-subhead">
              <h3>{t('analysis.sem.pulseTitle')}</h3>
              <span className="lc-analysis-detail">
                {t('analysis.sem.pulseMeta', { steps: fmt(semantics.stepCount), cot: fmt(semantics.reasoningTokens) })}
              </span>
            </div>
            {brackets.length > 0 && (
              <div className="lc-an-brackets" role="group" aria-label={t('analysis.sem.interactionsTitle')}>
                {brackets.map(b => (
                  <button key={`${b.index}/${b.start}`} type="button"
                    className={'lc-an-bracket' + (selectedInteraction === b.index ? ' lc-an-bracket-on' : '')}
                    style={{ flexGrow: b.count }}
                    onClick={() => { onSelectInteraction(selectedInteraction === b.index ? null : b.index) }}>
                    {b.label}
                  </button>
                ))}
              </div>
            )}
            <div className="lc-an-pulse" role="group" aria-label={t('analysis.sem.pulseTitle')}>
              {projection.steps.map((step, index) => {
                const metric = step.reasoningTokens > 0 ? step.reasoningTokens : step.tokens
                const heightPct = Math.max(8, Math.round((metric / maxStepMetric) * 100))
                const dimmed = selectedInteraction !== null && step.interactionIndex !== selectedInteraction
                const compact = compactionIndexSet.has(index)
                return (
                  <button key={step.seq} type="button"
                    className={'lc-an-pulse-bar' + (dimmed ? ' lc-an-pulse-dim' : '') + (compact ? ' lc-an-pulse-compact' : '')}
                    style={{ height: `${heightPct}%`, background: step.color }}
                    aria-label={t('analysis.findingStep', { n: step.step ?? step.seq })}
                    onMouseEnter={() => { setHoveredSeq(step.seq) }}
                    onFocus={() => { setHoveredSeq(step.seq) }}
                    onClick={() => { onPickStep(step.seq) }} />
                )
              })}
            </div>
            <div className="lc-an-pulse-foot">
              {hoveredStep !== undefined ? (
                <div className="lc-an-pulse-tip">
                  <strong>{t('analysis.findingStep', { n: hoveredStep.step ?? hoveredStep.seq })}</strong>
                  <span> · #{hoveredStep.interactionIndex} · {hoveredStep.categoryLabel}</span>
                  <span> · {t('tokens.thinking')} {fmt(hoveredStep.reasoningTokens)}</span>
                  {hoveredStep.errors > 0 && <span className="lc-an-tone-bad"> · {t('analysis.sem.stepErrors', { n: hoveredStep.errors })}</span>}
                </div>
              ) : (
                <span className="lc-analysis-detail">{t('analysis.sem.pulseHint')}</span>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
