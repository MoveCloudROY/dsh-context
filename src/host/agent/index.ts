import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../config'
import { createDiagnoseSessionTool } from './diagnoseSessionTool'
import { registerDiagnosticSkill } from './diagnosticSkill'
import { createEvidenceReaders, type EvidenceReaderOptions } from './evidenceReaders'
import { createInspectEvidenceTool } from './inspectEvidenceTool'
import { createListSessionsTool, type ListSessionsDeps } from './listSessionsTool'

type Dispose = () => void
type AgentTool = ReturnType<typeof createListSessionsTool | typeof createDiagnoseSessionTool | typeof createInspectEvidenceTool>
type ToolRegistry = { register(tool: AgentTool): unknown }
type AgentIntegrationOptions = EvidenceReaderOptions & ListSessionsDeps

function enabled(value: unknown): boolean {
  const ref = value as { get?: () => unknown } | undefined
  return (typeof ref?.get === 'function' ? ref.get() : value) === 'on'
}

function mountTools(ctx: Context, options: AgentIntegrationOptions): Dispose[] {
  const tools = ctx.get('tools') as ToolRegistry | undefined
  if (typeof tools?.register !== 'function') return []
  const { diagnose, inspect } = createEvidenceReaders(options)
  const registrations: Dispose[] = []
  for (const tool of [createListSessionsTool(options), createDiagnoseSessionTool(diagnose), createInspectEvidenceTool(inspect)]) {
    try {
      const dispose = tools.register(tool)
      if (typeof dispose === 'function') registrations.push(dispose as Dispose)
    } catch {
    }
  }
  return registrations
}

export function watchAgentIntegration(
  ctx: Context,
  config: Config,
  options: AgentIntegrationOptions,
): void {
  const reconciliations = new Set<() => void>()
  const watch = (name: string, mount: (inner: Context) => Dispose[]): void => {
    ctx.inject([name], (inner) => {
      let registrations: Dispose[] | null = null
      const clear = (): void => {
        const previous = registrations
        registrations = null
        for (const dispose of previous ?? []) {
          try {
            dispose()
          } catch {
          }
        }
      }
      const reconcile = (): void => {
        if (enabled(config.agentTools)) registrations ??= mount(inner)
        else clear()
      }
      reconciliations.add(reconcile)
      reconcile()
      return () => {
        reconciliations.delete(reconcile)
        clear()
      }
    })
  }
  ctx.on('loader/volatile-update' as never, () => {
    for (const reconcile of reconciliations) reconcile()
  })
  watch('tools', inner => mountTools(inner, options))
  watch('skills', inner => [registerDiagnosticSkill(inner)])
}
