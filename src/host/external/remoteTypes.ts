import type { Buffer } from 'node:buffer'

export type RemoteTransportKind = 'ssh' | 'relay'

export interface RemotePaseoSpec {
  id: string
  label: string
  endpoint: string
  transport: RemoteTransportKind
  sshTarget?: string
  source: 'configured' | 'saved'
}

export interface RemoteDaemonInfo {
  serverId?: string
  hostname?: string
  homeDir?: string
  version?: string
}

export interface RemoteFileEntry {
  relPath: string
  absPath: string
  size: number
  mtimeMs: number
  ino: number
}

export interface RemoteChunkResult {
  data: Buffer
  eof: boolean
  size: number
}

export interface RemoteTransport {
  readonly kind: RemoteTransportKind
  probe(signal?: AbortSignal): Promise<RemoteDaemonInfo | null>
  listFiles(filter?: { sessionIds?: ReadonlySet<string> }, signal?: AbortSignal): Promise<readonly RemoteFileEntry[] | null>
  readChunk(
    entry: Pick<RemoteFileEntry, 'absPath' | 'relPath'>,
    offset: number,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<RemoteChunkResult | null>
  dispose?(): Promise<void> | void
}

export type CommandResult = { stdout: Buffer; stderr: string; code: number }
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<CommandResult>
