import type { Context } from '@deepseek-ai/cordis'
import { createContextActivityDefinition } from './activity'
import { watchAnalysisChannel } from './analysis/route'
import { createCatalogService } from './catalog'
import { watchVersionChannel } from './versionRoute'
import { createCostSource } from './cost'
import { watchAttachmentChannel } from './attachment'
import { createToolAttribution } from './attribution'
import { watchBalanceChannel } from './balance'
import { watchActivityBackfill } from './backfill'
import { makeColdReadGate } from './coldRead'
import { watchCommandPageChannel } from './commandPages'
import { Config, historyBounds, resolveBounds } from './config'
import { createColdTimelineStates } from './coldTimeline'
import { watchDetailChannel, createDetailGate, type DetailChannelGate } from './detail'
import { watchDeltaChannel } from './delta'
import { DetailShadow } from './detailShadow'
import type { TimelineState } from './foldState'
import { observeOf, observeWithExternal } from './postRoute'
import { createAntigravityAdapter } from './external/antigravity'
import { createClaudeAdapter } from './external/claude'
import { createCodexAdapter } from './external/codex'
import { ExternalCorpus } from './external/corpus'
import { createPaseoAdapter } from './external/paseo'
import type { SessionQueryFace } from './faces'
import { isExternalSessionId } from '../shared/external'
import { ExternalRegistry } from './external/registry'
import type { ExternalTopology } from './external/topology'
import { watchExternalRoutes } from './external/routes'
import { createFallbackActivityDefinition, createFallbackHeadersDefinition, createFallbackTimelineDefinition } from './fallback'
import { watchFactsChannel } from './facts'
import { watchHistoryChannel } from './history'
import { watchHeadsChannel } from './headsRoute'
import { watchFleetChannel } from './fleet'
import { createContextHeadersDefinition } from './headers'
import { watchOverviewRoute } from './overview'
import { watchPromptInjection } from './promptInjection'
import { watchStepIdentity } from './stepIdentity'
import { watchSkillCatalog } from './skills'
import { watchRecomChannel } from './recoms'
import { watchSnapshotRoute } from './snapshotRoute'
import { watchTimelineRowSweep } from './sweep'
import { createContextTimelineDefinition } from './timeline'
import { detectHarnessVersion } from './version'
import { meetsBaseline } from '../shared/version'
import { createOverviewCache } from './overviewCache'
import { startFoldWorkerChannel } from './foldWorker'

export const name = 'dsh-context'

const OVERVIEW_WARM_DELAY_MS = 100

export const inject = ['sessionProjections']

export { Config } from './config'
export function apply(ctx: Context, config: Config): void {
  const coldReads = makeColdReadGate()
  const catalog = createCatalogService()
  const pricing = createCostSource(catalog)
  const harnessVersion = detectHarnessVersion(ctx)
  const registry = new ExternalRegistry(config)
  registry.register(createClaudeAdapter())
  registry.register(createCodexAdapter())
  registry.register(createAntigravityAdapter())
  registry.register(createPaseoAdapter())
  let overview: ReturnType<typeof watchOverviewRoute> | null = null
  let warmTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleOverview = (): void => {
    if (warmTimer !== null) return
    warmTimer = setTimeout(() => {
      warmTimer = null
      void overview?.warm()
    }, OVERVIEW_WARM_DELAY_MS)
    ;(warmTimer as { unref?: () => void }).unref?.()
  }
  const sessionQuery = () => ctx.get('sessionQuery') as SessionQueryFace | undefined
  const external = new ExternalCorpus(registry, coldReads, config, sessionQuery, scheduleOverview)
  registry.setTopology(ids => external.topology(ids))
  const observe = (c: Context, topology?: ExternalTopology | null) => observeWithExternal(c, registry, topology)
  ctx.effect(() => () => { catalog.dispose() }, 'dsh-context: catalog cache')
  ctx.effect(() => () => { registry.dispose() }, 'dsh-context: external registry')
  ctx.effect(() => () => { external.dispose() }, 'dsh-context: external corpus')
  watchExternalRoutes(ctx, registry, coldReads, config)
  watchVersionChannel(ctx, catalog)
  watchBalanceChannel(ctx, harnessVersion ?? '0.0.0')
  watchRecomChannel(ctx)
  watchSkillCatalog(ctx)
  watchFleetChannel(ctx, coldReads, {
    familyOf: id => external.familyOf(id),
    observe: async (c, ids) => {
      const topology = await external.topology(ids)
      const native = observeOf(c)
      return async (id, options) => {
        if (isExternalSessionId(id)) return await registry.observe(id, topology ?? null)
        const observation = await native?.(id, options)
        return registry.augmentNative(id, observation, topology)
      }
    },
  })
  watchAttachmentChannel(ctx, coldReads)
  if (harnessVersion !== undefined && !meetsBaseline(harnessVersion)) {
    ctx.sessionProjections.register(createFallbackTimelineDefinition(harnessVersion) as never)
    ctx.sessionProjections.register(createFallbackHeadersDefinition() as never)
    ctx.sessionProjections.register(createFallbackActivityDefinition() as never)
    return
  }
  watchAnalysisChannel(ctx, { coldReads, observe, prepare: sessionId => external.topology([sessionId]) })
  const attribution = createToolAttribution(ctx, harnessVersion)
  watchStepIdentity(ctx)
  const gate = createDetailGate(ctx)
  const bounds = resolveBounds(config)
  const shadow = new DetailShadow(ctx, historyBounds(bounds), coldReads, () => observeOf(ctx))
  watchDetailChannel(ctx, bounds, coldReads, gate, shadow, pricing, { observe })
  const deltaGate: DetailChannelGate = { ...gate, live: false }
  const ownerOf = attribution.ownerOf.bind(attribution)
  const coldStates = createColdTimelineStates(ctx, bounds, { coldReads, resolve: ownerOf, observe })
  watchDeltaChannel(ctx, bounds, coldReads, deltaGate, shadow, ownerOf, coldStates)
  const detailStateOf = (id: string): Promise<TimelineState | null> => shadow.stateOf(id)
  watchFactsChannel(ctx, bounds, { gates: gate, coldStates, detailState: detailStateOf, cost: pricing })
  watchHistoryChannel(ctx, bounds, { coldReads, detailState: detailStateOf, observe })
  watchCommandPageChannel(ctx, bounds, coldReads, { observe })
  const cache = createOverviewCache({ config })
  watchHeadsChannel(ctx, { bounds, coldReads, cost: pricing, cache, observe })
  gate.retain('contextTimeline', ctx.sessionProjections.register(createContextTimelineDefinition(config, () => gate.live, pricing)))
  ctx.sessionProjections.register(createContextHeadersDefinition(name => attribution.ownerOf(name)))
  ctx.sessionProjections.register(createContextActivityDefinition())
  watchTimelineRowSweep(ctx)
  ctx.effect(() => () => {
    if (warmTimer !== null) clearTimeout(warmTimer)
    warmTimer = null
  }, 'dsh-context: overview warm schedule')
  const backfill = watchActivityBackfill(ctx, coldReads, undefined, {
    ownCache: cache,
    config,
    autoStart: true,
    onStart: () => { catalog.ensure() },
    onChange: scheduleOverview,
  })
  watchSnapshotRoute(ctx, backfill, cache, pricing)
  overview = watchOverviewRoute(ctx, pricing, backfill, { cache, external })
  watchPromptInjection(ctx, config)
}

export { startFoldWorkerChannel }

export type { Category, ContextEventRecord, RequestRecord, Snapshot, ContextTimeline, SurfaceNode } from '../shared/types'
export type { ActivityDay, ContextActivity, ContextHeaders, HeaderRecord, HeaderTool, ContextTimelineDetail, TimelineCounts, TimelineLast } from '../shared/types'
export type { PlatformBalance, PlatformBalanceEntry, SkillInfo } from '../shared/types'
export type { ActivityState } from './activity'
export type { TimelineState } from './foldState'
export type { HeadersState } from './headers'
