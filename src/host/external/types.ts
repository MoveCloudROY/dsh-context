import type {
  ExternalContentRequest,
  ExternalContentResponse,
  ExternalSessionMeta,
  HarnessKind,
  OrchestratorEdgeKind,
  OrchestratorKind,
} from '../../shared/external'

type CanonicalJson = null | boolean | number | string | readonly CanonicalJson[] | { readonly [key: string]: CanonicalJson }

export interface CanonicalEvent {
  readonly seq: number
  readonly timestamp: number
  readonly type: string
  readonly data: CanonicalJson
  readonly surfaceOp?: 'append' | { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
  readonly sourceEventSeqs?: readonly number[]
  readonly ignorable?: true
}

export interface ExternalAdapterConfig {
  readonly root: string
}

export interface DiscoveredExternalSession {
  readonly meta: ExternalSessionMeta
  readonly ref: string
}

export interface ExternalSessionStamp {
  readonly revision: string
}

export interface ReadExternalEventsOptions {
  readonly signal?: AbortSignal
}

export interface ExternalEventRead extends ExternalSessionStamp {
  readonly events: readonly CanonicalEvent[]
}

export type ExternalContentQuery = Omit<ExternalContentRequest, 'sessionId' | 'maxChars'> & { readonly maxChars: number }

export interface HarnessAdapter {
  readonly harness: Exclude<HarnessKind, 'dsh'>
  readonly version: number
  discover(config: ExternalAdapterConfig): Promise<readonly DiscoveredExternalSession[]>
  stat(ref: DiscoveredExternalSession): Promise<ExternalSessionStamp | null>
  readEvents(ref: DiscoveredExternalSession, options?: ReadExternalEventsOptions): Promise<ExternalEventRead | null>
  readContent(ref: DiscoveredExternalSession, query: ExternalContentQuery): Promise<ExternalContentResponse | null>
}

export interface OrchestratorTargetRef {
  readonly harness: HarnessKind
  readonly nativeSessionId: string
}

export interface OrchestratorNode {
  readonly id: string
  readonly session: ExternalSessionMeta
  readonly workspaceId?: string
  readonly provider?: string
  readonly targetRef?: OrchestratorTargetRef
  readonly model?: string
  readonly thinking?: string
  readonly mode?: string
  readonly status?: string
}

export interface OrchestratorEdge {
  readonly parentId: string
  readonly childId: string
  readonly kind: OrchestratorEdgeKind
  readonly dispatchedAt?: number
}

export interface OrchestratorProject {
  readonly id: string
  readonly root: string
  readonly displayName?: string
}

export interface OrchestratorWorkspace {
  readonly id: string
  readonly projectId: string
  readonly cwd: string
  readonly mainRepoRoot?: string
  readonly worktreeRoot?: string
  readonly branch?: string
  readonly baseBranch?: string
  readonly displayName?: string
}

export interface OrchestratorSnapshot {
  readonly nodes: readonly OrchestratorNode[]
  readonly edges: readonly OrchestratorEdge[]
  readonly projects: readonly OrchestratorProject[]
  readonly workspaces: readonly OrchestratorWorkspace[]
}

export interface OrchestratorAdapter {
  readonly orchestrator: OrchestratorKind
  readonly version: number
  discoverTopology(config: ExternalAdapterConfig): Promise<OrchestratorSnapshot>
}
