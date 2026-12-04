import { expect, test } from 'vitest'
import { DICTS, type DictKey } from '../../src/client/i18n'
import { makeTranslate } from './helpers/kit'

test('translates analysis labels and preserves every interpolation across all eight locales', () => {
  const labels = (Object.keys(DICTS.en) as DictKey[]).filter(key => key === 'tab.analysis' || key.startsWith('analysis.'))
  expect(labels.length).toBeGreaterThan(60)
  for (const dict of Object.values(DICTS)) {
    for (const label of labels) {
      expect(dict[label].trim()).not.toBe('')
      expect(dict[label].match(/\{\w+\}/g)).toEqual(DICTS.en[label].match(/\{\w+\}/g))
    }
  }
  const stepLabels = Object.keys(DICTS).map(locale => makeTranslate(locale)('analysis.findingStep', { n: 42 }))
  expect(new Set(stepLabels).size).toBe(8)
  for (const label of stepLabels) expect(label).toMatch(/42$/)
})

test('translates both recording-gap labels in all eight locales', () => {
  for (const key of ['cat.unrecorded', 'cat.unrecordedTip'] as const) {
    const labels = Object.values(DICTS).map(dict => dict[key].trim())
    expect(labels.every(label => label !== '')).toBe(true)
    expect(new Set(labels).size).toBe(8)
  }
})

test('translates every remote host filter and preference label in all eight locales', () => {
  const keys = [
    'external.host', 'external.hostAll', 'external.hostLocal', 'external.hostSyncing', 'external.hostOffline',
    'settings.external.remotes', 'settings.external.remotesPlaceholder', 'settings.external.remotesTip',
    'settings.external.savedHosts', 'settings.external.savedHostsTip',
  ] as const
  for (const key of keys) {
    const labels = Object.values(DICTS).map(dict => dict[key].trim())
    expect(labels.every(label => label !== '')).toBe(true)
    expect(new Set(labels).size).toBe(8)
  }
})
