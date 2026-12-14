import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { type CatalogService } from '../../src/host/catalog'
import { createCostSource, withCost, withDetailCost } from '../../src/host/cost'
import { priceFaceOf, priceResolutionOf, pricesBookOf, type ModelBook } from '../../src/shared/pricing'
import { type SessionCostUsage } from '../../src/shared/types'

describe('cost', () => {

const USING = {
  deepseek: {
    'deepseek-v4-flash': {
      peak: { uncached: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0, output: 1_000_000 },
      off: { uncached: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000 },
    },
  },
} satisfies SessionCostUsage

const BOOK_PAYLOAD = {
  deepseek: {
    models: {
      'deepseek-v4-flash': {
        cost: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: 0.15 },
        canonical_model_id: 'deepseek/deepseek-v4-flash',
      },
    },
  },
  mystery: {
    models: {
      unknown: { cost: { input: 1, output: 2 } },
    },
  },
}

function bookOf(): ModelBook {
  const book = pricesBookOf(BOOK_PAYLOAD)
  assert.ok(book !== null)
  return book
}

function catalogOf(book: ModelBook | null, current: string | undefined = '0.82.2'): CatalogService {
  return {
    ensure: () => {},
    book: () => book,
    pricesVersion: () => 0,
    version: async () => ({ value: null, ready: false, failed: false, checkedAt: 0 }),
    prices: async () => ({ value: null, ready: book !== null, failed: false, checkedAt: 0 }),
    currentVersion: () => current,
    dispose: () => {},
  }
}

describe('host cost source', () => {
  test('returns undefined for an absent usage and a pending read before the catalog is ready', () => {
    const cost = createCostSource(catalogOf(null))
    assert.equal(cost.read(undefined), undefined)
    assert.equal(cost.read(null), undefined)
    assert.deepEqual(cost.read(USING), { usd: null, ready: false })
    assert.equal(cost.usd(USING), null)
    assert.equal(cost.usd(null), null)
    assert.equal(cost.ready(), false)
  })

  test('complete requires every model to resolve a price', () => {
    const cost = createCostSource(catalogOf(bookOf()))
    assert.equal(cost.complete(undefined), false)
    assert.equal(cost.complete(null), false)
    assert.equal(cost.complete({}), false)
    assert.equal(cost.complete(USING), true)
    assert.equal(cost.complete({ ghost: { phantom: { peak: { uncached: 1, cacheRead: 0, cacheWrite: 0, output: 0 } } } }), false)
    assert.equal(cost.complete({ ...USING, ghost: { phantom: { peak: { uncached: 1, cacheRead: 0, cacheWrite: 0, output: 0 } } } }), false)
    assert.equal(createCostSource(catalogOf(null)).complete(USING), false)
  })

  test('computes USD with the DeepSeek peak factor and resolves price faces', () => {
    const cost = createCostSource(catalogOf(bookOf()))
    assert.equal(cost.ready(), true)
    const read = cost.read(USING)
    assert.ok(read !== undefined)
    assert.equal(read.ready, true)
    const peak = (0.15 + 0.003 + 0.6) * 2
    const off = 0.15 + 0.6
    assert.ok(Math.abs((read.usd ?? 0) - (peak + off)) < 1e-9)
    assert.deepEqual(read.faces?.map(face => [face.provider, face.model, face.via, face.confidence]), [
      ['deepseek', 'deepseek-v4-flash', 'direct', 'high'],
    ])
    assert.equal(read.misses, undefined)
    assert.ok(Math.abs((cost.usd(USING) ?? 0) - (peak + off)) < 1e-9)
  })

  test('reports unpriced models as misses and an empty usage without money', () => {
    const cost = createCostSource(catalogOf(bookOf()))
    const read = cost.read({
      ghost: { phantom: { peak: { uncached: 10, cacheRead: 0, cacheWrite: 0, output: 0 } } },
    })
    assert.ok(read !== undefined)
    assert.equal(read.usd, null)
    assert.equal(read.faces, undefined)
    assert.deepEqual(read.misses?.map(miss => miss.provider), ['ghost'])
    const empty = cost.read({})
    assert.ok(empty !== undefined)
    assert.equal(empty.usd, null)
    assert.equal(empty.ready, true)
    assert.equal(empty.faces, undefined)
    assert.equal(empty.misses, undefined)
  })

  test('resolves a face without a canonical id and reports ambiguous candidates', () => {
    const plain = createCostSource(catalogOf(bookOf()))
    const read = plain.read({
      mystery: { unknown: { peak: { uncached: 2, cacheRead: 0, cacheWrite: 0, output: 0 } } },
    })
    assert.ok(read !== undefined)
    assert.equal(read.faces?.[0].canonical, undefined)
    assert.ok((read.usd ?? 0) > 0)
    const ambiguousBook = pricesBookOf({
      alpha: { models: { shared: { cost: { input: 1, output: 2 } } } },
      beta: { models: { shared: { cost: { input: 3, output: 4 } } } },
    })
    assert.ok(ambiguousBook !== null)
    const ambiguous = createCostSource(catalogOf(ambiguousBook)).read({
      zzz: { shared: { peak: { uncached: 1, cacheRead: 0, cacheWrite: 0, output: 0 } } },
    })
    assert.ok(ambiguous !== undefined)
    assert.equal(ambiguous.usd, null)
    assert.deepEqual(ambiguous.misses?.map(miss => [miss.reason, miss.candidates]), [['ambiguous', 2]])
  })

  test('adds costRead to timeline-shaped values only when a usage exists', () => {
    const cost = createCostSource(catalogOf(bookOf()))
    const plain = { ok: true }
    assert.equal(withCost(undefined, plain), plain)
    assert.equal(withCost(cost, plain), plain)
    const timeline = { ok: true, cost: USING }
    const priced = withCost(cost, timeline)
    assert.notEqual(priced, timeline)
    assert.equal(priced.costRead?.ready, true)
    assert.ok(typeof priced.costRead?.usd === 'number')
  })

  test('wraps detail heads with host cost and passes unusable details through', () => {
    const cost = createCostSource(catalogOf(bookOf()))
    const untouched = { rev: 1 }
    assert.deepEqual(withDetailCost(undefined, untouched), untouched)
    const bare = { rev: 1 }
    assert.equal(withDetailCost(cost, bare), bare)
    const detail = { rev: 2, head: { ok: true, cost: USING } }
    const wrapped = withDetailCost(cost, detail)
    assert.notEqual(wrapped, detail)
    assert.equal(wrapped.head.costRead?.ready, true)
  })
})

describe('host cost source plumbing', () => {
  test('every cost read ensures the catalogue and exposes its price version', () => {
    let ensures = 0
    let version = 0
    const base = catalogOf(bookOf())
    const cost = createCostSource({
      ...base,
      ensure: () => { ensures += 1 },
      pricesVersion: () => version,
    })
    assert.equal(cost.version?.(), 0)
    const read = cost.read(USING)
    assert.equal(read?.ready, true)
    assert.equal(ensures, 1, 'a ready book still asks for the TTL refresh check')
    cost.usd(USING)
    assert.equal(ensures, 2)
    version = 7
    assert.equal(cost.version?.(), 7)
  })
})

describe('effort suffix, canonical stem, and provider alias fallbacks', () => {
  const FALLBACK_BOOK = pricesBookOf({
    google: {
      models: {
        'gemini-4-neon': { cost: { input: 3, output: 15, cache_read: 0.15 }, canonical_model_id: 'google/gemini-4-neon' },
        'gemini-4-hydrogen': { cost: { input: 1.5, output: 7.5, cache_read: 0.075 }, canonical_model_id: 'google/gemini-4-hydrogen' },
      },
    },
    'nano-gpt': {
      models: {
        'google/gemini-3.1-pro-preview-high': { cost: { input: 2.5, output: 14 }, canonical_model_id: 'google/gemini-3.1-pro-preview' },
        'google/gemini-3.1-pro-preview': { cost: { input: 2, output: 12 }, canonical_model_id: 'google/gemini-3.1-pro-preview' },
      },
    },
    deepseek: {
      models: {
        'deepseek-v4-flash': { cost: { input: 0.15, output: 0.6, cache_read: 0.003 }, canonical_model_id: 'deepseek/deepseek-v4.1-flash-1017' },
        'deepseek-flash': { cost: { input: 0.15, output: 0.6, cache_read: 0.003 }, canonical_model_id: 'deepseek/deepseek-v4.1-flash-1017' },
        'deepseek-v4-pro': { cost: { input: 0.66, output: 1.98 }, canonical_model_id: 'deepseek/deepseek-v4-pro-0813' },
      },
    },
    vercel: {
      models: {
        'deepseek/deepseek-v4.1-flash-1017': { cost: { input: 0.3, output: 1.2 }, canonical_model_id: 'deepseek/deepseek-v4.1-flash-1017' },
        'deepseek/deepseek-v4.1-flash-1017-fast': { cost: { input: 0.6, output: 2.4 }, canonical_model_id: 'deepseek/deepseek-v4.1-flash-1017' },
        'google/gemini-4-neon': { cost: { input: 3, output: 15 }, canonical_model_id: 'google/gemini-4-neon' },
      },
    },
    opencode: {
      models: {
        'mimo-v2.5-free': { cost: { input: 0, output: 0 }, canonical_model_id: 'xiaomi/mimo-v2.5' },
        'google/gemini-4-neon': { cost: { input: 3, output: 15 }, canonical_model_id: 'google/gemini-4-neon' },
      },
    },
    openrouter: {
      models: {
        'meta/muse-ember-1.1:free': { cost: { input: 0, output: 0 }, canonical_model_id: 'meta/muse-ember-1.1' },
        'google/gemini-4-neon': { cost: { input: 3, output: 15 }, canonical_model_id: 'google/gemini-4-neon' },
      },
    },
    inco: {
      models: {
        'deepseek-v4.1-flash:fast': { cost: { input: 0.6, output: 2.4 }, canonical_model_id: 'deepseek/deepseek-v4.1-flash-1017' },
        'google/gemini-4-neon': { cost: { input: 3, output: 15 }, canonical_model_id: 'google/gemini-4-neon' },
      },
    },
    xiaomi: { models: { 'mimo-v2.5': { cost: { input: 0.14, output: 0.28 }, canonical_model_id: 'xiaomi/mimo-v2.5' } } },
    meta: { models: { 'muse-ember-1.1': { cost: { input: 1.25, output: 4.25 }, canonical_model_id: 'meta/muse-ember-1.1' } } },
    openai: {
      models: {
        'gpt-6.2-sol': { cost: { input: 2, output: 10, cache_read: 0.1 }, canonical_model_id: 'openai/gpt-6.2-sol' },
        'gpt-daybreak-red-latest': { cost: { input: 12.5, output: 75 }, canonical_model_id: 'openai/gpt-5.6-cyber' },
      },
    },
    acme: {
      models: {
        'foo': { cost: { input: 1, output: 2 }, canonical_model_id: 'acme/foo' },
        'foo-special': { cost: { input: 5, output: 10 }, canonical_model_id: 'acme/foo-medium' },
        'bar-a': { cost: { input: 1, output: 2 }, canonical_model_id: 'acme/bar-0813' },
        'bar-b': { cost: { input: 3, output: 6 }, canonical_model_id: 'acme/bar-0813' },
        'dup-1.0': { cost: { input: 1, output: 2 } },
        'dup-1-0': { cost: { input: 3, output: 6 } },
      },
    },
    zai: { models: { 'glm-5.3': { cost: { input: 1.4, output: 4.4 }, canonical_model_id: 'zhipuai/glm-5.3' } } },
    xai: { models: { 'grok-4.6': { cost: { input: 2, output: 6 }, canonical_model_id: 'xai/grok-4.6' } } },
    alibaba: { models: { qwen3: { cost: { input: 0.5, output: 1.5 }, canonical_model_id: 'alibaba/qwen3' } } },
    solo: { models: { 'only-high': { cost: { input: 1, output: 2 } } } },
  })

  test('strips effort and tier suffixes as a fallback while letting exact listings win and blocking reverse or -max matches', () => {
    assert.deepEqual(priceFaceOf(FALLBACK_BOOK, 'google', 'gemini-4-neon-xhigh'), {
      pid: 'google',
      mid: 'gemini-4-neon',
      rate: { hit: 0.15, miss: 3, write: 3, out: 15 },
      via: 'branch-normalized',
      confidence: 'medium',
      canonical: 'google/gemini-4-neon',
    })
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'google', 'gemini-4-hydrogen-tiered-high')?.mid, 'gemini-4-hydrogen')
    assert.equal(priceFaceOf(FALLBACK_BOOK, '', 'gemini-4-neon-xhigh')?.pid, 'google')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'proxy', 'unknown-org/gemini-4-hydrogen-tiered-high')?.pid, 'google')
    assert.deepEqual(priceFaceOf(FALLBACK_BOOK, 'nano-gpt', 'google/gemini-3.1-pro-preview-high'), {
      pid: 'nano-gpt',
      mid: 'google/gemini-3.1-pro-preview-high',
      rate: { hit: 2.5, miss: 2.5, write: 2.5, out: 14 },
      via: 'direct',
      confidence: 'high',
      canonical: 'google/gemini-3.1-pro-preview',
    })
    assert.deepEqual(priceResolutionOf(FALLBACK_BOOK, 'solo', 'only'), { kind: 'unpriced', miss: { reason: 'model-unknown' } })
    assert.deepEqual(priceResolutionOf(FALLBACK_BOOK, 'alibaba', 'qwen3-max'), { kind: 'unpriced', miss: { reason: 'model-unknown' } })
  })

  test('resolves maker-owned canonical stems without letting reseller variants hijack paid queries or losing to effort stripping', () => {
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'deepseek', 'deepseek-v4.1-flash-1017')?.rate.miss, 0.15)
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'deepseek-official', 'deepseek-v4.1-flash')?.rate.miss, 0.15)
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'deepseek', 'deepseek-v4.1-flash-xhigh')?.rate.miss, 0.15)
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'custom', 'deepseek-v4.1-flash')?.pid, 'deepseek')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'vercel', 'deepseek-v4.1-flash')?.pid, 'deepseek')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'opencode', 'mimo-v2.5')?.pid, 'xiaomi')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'openrouter', 'meta/muse-ember-1.1')?.pid, 'meta')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'inco', 'deepseek-v4.1-flash')?.pid, 'deepseek')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'acme', 'foo-medium')?.mid, 'foo-special')
    assert.deepEqual(priceResolutionOf(FALLBACK_BOOK, 'acme', 'bar'), { kind: 'unpriced', miss: { reason: 'ambiguous', candidates: 2 } })
    assert.deepEqual(priceResolutionOf(FALLBACK_BOOK, 'acme', 'dup_1_0'), { kind: 'unpriced', miss: { reason: 'ambiguous', candidates: 2 } })
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'openai', 'gpt-5.6-cyber')?.mid, 'gpt-daybreak-red-latest')
    assert.deepEqual(priceResolutionOf(FALLBACK_BOOK, 'deepseek', 'deepseek-v4.1-flash-0731'), { kind: 'unpriced', miss: { reason: 'model-unknown' } })
  })

  test('maps openai-codex, z-ai, and x-ai provider aliases to their models.dev branches', () => {
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'openai-codex', 'gpt-6.2-sol')?.pid, 'openai')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'z-ai', 'glm-5.3')?.pid, 'zai')
    assert.equal(priceFaceOf(FALLBACK_BOOK, 'x-ai', 'grok-4.6')?.pid, 'xai')
  })
})
})
