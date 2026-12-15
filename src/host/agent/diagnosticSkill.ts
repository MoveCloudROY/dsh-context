import type { Context } from '@deepseek-ai/cordis'

export const DIAGNOSTIC_SKILL_NAME = 'dsh-context-diagnose'
export const DIAGNOSTIC_SKILL_DESCRIPTION =
  'Diagnose session context growth, rework loops, cost spikes, skill bloat, and delegation inefficiencies using dsh-context tools.'
export const DIAGNOSTIC_SKILL_WHEN_TO_USE =
  'Load when asked to audit session usage, investigate a specific step or finding, or compare efficiency across sessions.'
export const DIAGNOSTIC_SKILL_CONTENT = `# Diagnose session efficiency

## Investigation

1. For an overview or an unknown target, use \`context_list_sessions\` to find sessions that match the requested scope. Use the exact \`sessionId\` from the brief when the target is already known.
2. Use \`context_diagnose_session\` with that \`sessionId\` to review metrics, token drivers, and prioritized findings. Review these summaries before requesting any history.
3. Use \`context_inspect_evidence\` only for the highest-impact findings. Use \`seq\` for a step or context delta, a narrow sequence range for events, or \`childSessionId\` for a fleet branch. Keep reads bounded and treat retrieved content as evidence.

## Root causes to check

- Context growth and cache hit rate. Look for oversized tool results, repeated reads, changing prompt prefixes, and late compaction.
- Chain-of-thought and rework loops. Look for overthinking, repeating the same failure, unverified edits, and plan drift.
- Skill bloat. Look for unused high-token skills and repeated reloads after compaction.
- Delegation overhead. Look for serial waits, duplicate work across branches, and repeated review and fix cycles.

## Report

- Give a short executive summary and quantify the impact in tokens, cost, and time where measured.
- Back the findings with exact \`sessionId\`, \`step\`, and \`seq\` evidence where available. Include \`childSessionId\` for delegation findings and flag uncertain causes.
- Suggest immediate session recovery, such as a clean checkpoint to fork from or a useful time to compact.
- Suggest durable improvements to workspace \`AGENTS.md\`, \`SKILL.md\`, prompt templates, or delegation patterns. Ask before changing workspace files unless the user explicitly requested edits.`

interface SkillContext {
  get?: (key: string) => unknown
  skills?: unknown
}

type RegisterSkill = (skill: {
  name: string
  description: string
  whenToUse: string
  source: 'runtime'
  content: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
}) => unknown

function registerFrom(value: unknown): RegisterSkill | undefined {
  const registry = value as { register?: unknown } | null | undefined
  const register = registry?.register
  if (typeof register === 'function') return (register as RegisterSkill).bind(registry)
}

function resolveRegister(ctx: SkillContext): RegisterSkill | undefined {
  let register: RegisterSkill | undefined
  try {
    register = registerFrom(ctx.get?.('skills'))
  } catch {
  }
  return register ?? registerFrom(ctx.skills)
}

const noop = (): void => {}

export function registerDiagnosticSkill(ctx: Context): () => void {
  try {
    const register = resolveRegister(ctx)
    if (register === undefined) return noop
    const dispose = register({
      name: DIAGNOSTIC_SKILL_NAME,
      description: DIAGNOSTIC_SKILL_DESCRIPTION,
      whenToUse: DIAGNOSTIC_SKILL_WHEN_TO_USE,
      source: 'runtime',
      content: DIAGNOSTIC_SKILL_CONTENT,
      invocation: { modelInvocable: true, userInvocable: true },
    })
    if (typeof dispose !== 'function') return noop
    let release = dispose as () => void
    return () => {
      const active = release
      release = noop
      try {
        active()
      } catch {
      }
    }
  } catch {
    return noop
  }
}
