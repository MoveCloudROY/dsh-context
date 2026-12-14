import type { CotAnalysis } from '../host/analysis/cot'
import type { DelegationAnalysis } from '../host/analysis/delegation'
import type { SemanticAiCategory, SemanticAiInteractionTag, SemanticAiResponse, SemanticAiStepTag } from '../host/analysis/semanticAi'
import type { InteractionIntent, SemanticBucketStat, SemanticCategory, SemanticInteraction, SemanticsAnalysis, SemanticStep } from '../host/analysis/semantics'
import type { SkillAnalysis } from '../host/analysis/skills'
import type { TaskFlowAnalysis } from '../host/analysis/taskFlow'

export type { CotAnalysis, CotFinding, CotStepSummary } from '../host/analysis/cot'
export type { ConcurrencySample, DelegationAnalysis, DelegationBranch, DelegationFinding, DelegationOptions, ReviewLoopRecord } from '../host/analysis/delegation'
export type { SemanticAiCategory, SemanticAiInteractionTag, SemanticAiResponse, SemanticAiStepTag }
export type { InteractionIntent, SemanticBucketStat, SemanticCategory, SemanticInteraction, SemanticsAnalysis, SemanticStep }
export type { SkillAnalysis, SkillFinding, SkillToolSuccess, SkillUsageRow } from '../host/analysis/skills'
export type { PhaseSegment, PhaseTransition, TaskFlowAnalysis, TaskFlowFinding, TaskRecord } from '../host/analysis/taskFlow'

export const ANALYSIS_PARTS = ['cot', 'semantics', 'skills', 'taskFlow', 'delegation'] as const
export type AnalysisPart = (typeof ANALYSIS_PARTS)[number]

export const ANALYSIS_VERSION = 1

export interface AnalysisRequest {
  sessionId: string
  parts?: readonly AnalysisPart[]
}

export interface SemanticAiRequest {
  sessionId: string
  prompt: string
  provider?: string
  model?: string
  force?: boolean
}

export interface SessionAnalysisResponse {
  version: typeof ANALYSIS_VERSION
  sessionId: string
  revision?: string
  parts: {
    cot?: CotAnalysis
    semantics?: SemanticsAnalysis
    skills?: SkillAnalysis
    taskFlow?: TaskFlowAnalysis
    delegation?: DelegationAnalysis
  }
}
