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
