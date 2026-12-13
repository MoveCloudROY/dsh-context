import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  antigravityTaskFinishOf,
  antigravityTaskStartOf,
  claudeCliOutputOf,
  cliSubagentCallsOf,
  cliSubagentCatalogOf,
  cliSubagentCatalogsOf,
  cliSubagentLabelOf,
  cliSubagentOutputOf,
  cliSubagentSessionIdOf,
  cliSubagentTaskOf,
  cliSubagentTasksOf,
  codexOutputOf,
  codexSessionIdsOf,
  directHarnessCliCallsOf,
  normalizeShellCommand,
  paseoResult,
  paseoText,
  unquote,
} from '../../src/host/cliSubagents'
import { makeColdReadGate } from '../../src/host/coldRead'
import { ExternalCorpus } from '../../src/host/external/corpus'
import { ExternalRegistry } from '../../src/host/external/registry'
import { mergeTopology, overlaySession } from '../../src/host/external/topology'
import type { CanonicalEvent, DiscoveredExternalSession, HarnessAdapter } from '../../src/host/external/types'

const STORAGE_DIR = { value: '' }

vi.mock('../../src/host/storage', async () => {
  const actual = await vi.importActual<typeof import('../../src/host/storage')>('../../src/host/storage')
  return {
    ...actual,
    storagePathOf: (name: string) => join(STORAGE_DIR.value, name),
  }
})

const UUID_A = '01a26bda-c3ae-7241-b550-98af7ca2b876'
const UUID_B = '01a26bbb-065a-7231-a883-41d648fec76b'

describe('cliSubagents', () => {
  it('parses paseo, codex, and claude CLI subagent invocations across wrappers, chains, and substitutions', () => {
    expect(cliSubagentCallsOf('echo hello')).toEqual([])
    expect(directHarnessCliCallsOf('paseo run "Task"')).toEqual([])
    expect(unquote('"hello \\"world\\""')).toBe('hello "world"')
    expect(unquote('"truncated \\n text')).toBe('truncated \\n text')
    expect(unquote("'single truncated")).toBe('single truncated')
    expect(normalizeShellCommand('cd "/repo" && codex \\\n  exec "check"')).toBe('codex    exec "check"')

    const script = [
      'FOO=1 env -u BAR timeout -s TERM 60 nohup command /usr/bin/codex exec -m gpt-6.2-sol -o /tmp/audit_report.md "Run audit"',
      `A1=$(paseo run --no-wait --json --model=gpt-6.2-sol --title "Worker (1)" --prompt "Inspect")`,
      `B1=\`paseo send ${UUID_A} --prompt-file fix.md\``,
      'cat spec.md | codex exec -',
      'codex exec < prompt.txt',
      `codex exec resume ${UUID_A} -m gpt-6.2-sol "Fix issue"`,
      'codex exec resume --last "Continue"',
      `codex resume ${UUID_B} "Follow up"`,
      'codex review "Check diff"',
      'claude -p="Summarize changes" --model claude-sonnet-4-6',
      `claude --print --resume ${UUID_A} "Apply patch"`,
      'cat in.md | claude -p',
      'paseo run --no-wait "bg task" &',
      'true || codex review',
      'echo "ignored; codex exec fake" # codex exec comment',
      'echo \'single quote codex exec fake\' && codex --help && codex exec --version && codex mcp list',
      'codex exec && codex exec resume && codex resume not-a-uuid',
      'claude --help && claude mcp list && claude -p && claude "interactive"',
      'paseo --help && paseo run --help && paseo status && paseo run && paseo send',
      'echo $(echo $(echo $(echo $(codex exec "Too deep"))))',
      'echo $(echo "escaped \\"quote\\" \'single\' (nested)" && paseo run "Nested")',
      "echo $(echo 'single \\' && paseo run \"FromSingle\")",
      'codex exec resume -o /tmp/resumed.md',
      'codex exec resume --last -',
      'codex exec resume - < prompt.txt',
      `codex resume ${UUID_B}`,
      'echo `echo \\`escaped\\` && codex review`',
      'codex exec -o /tmp/.md "Has prompt" > /tmp/out.log 2>&1',
      'codex exec -- "Dash prompt"',
    ].join('\n')

    const calls = cliSubagentCallsOf(script)
    expect(calls).toEqual([
      { source: 'codex', action: 'run', value: 'Run audit', text: 'Run audit', title: 'audit_report', model: 'gpt-6.2-sol', async: false },
      { source: 'paseo', action: 'run', value: 'Inspect', text: 'Inspect', title: 'Worker (1)', model: 'gpt-6.2-sol', async: true },
      { source: 'paseo', action: 'send', value: UUID_A, text: 'fix.md', async: false },
      { source: 'codex', action: 'run', value: 'codex exec', text: '', async: false },
      { source: 'codex', action: 'run', value: 'codex exec', text: '', async: false },
      { source: 'codex', action: 'send', value: UUID_A, text: 'Fix issue', model: 'gpt-6.2-sol', async: false },
      { source: 'codex', action: 'run', value: 'Continue', text: 'Continue', async: false },
      { source: 'codex', action: 'send', value: UUID_B, text: 'Follow up', async: false },
      { source: 'codex', action: 'run', value: 'Check diff', text: 'Check diff', title: 'codex review', async: false },
      { source: 'claude', action: 'run', value: 'Summarize changes', text: 'Summarize changes', model: 'claude-sonnet-4-6', async: false },
      { source: 'claude', action: 'send', value: UUID_A, text: 'Apply patch', async: false },
      { source: 'claude', action: 'run', value: 'claude -p', text: '', async: false },
      { source: 'paseo', action: 'run', value: 'bg task', text: 'bg task', async: true },
      { source: 'codex', action: 'run', value: 'codex review', text: '', title: 'codex review', async: false },
      { source: 'paseo', action: 'run', value: 'Nested', text: 'Nested', async: false },
      { source: 'paseo', action: 'run', value: 'FromSingle', text: 'FromSingle', async: false },
      { source: 'codex', action: 'run', value: 'resumed', text: '', title: 'resumed', async: false },
      { source: 'codex', action: 'run', value: 'codex exec resume', text: '', async: false },
      { source: 'codex', action: 'send', value: UUID_B, text: '', async: false },
      { source: 'codex', action: 'run', value: 'codex review', text: '', title: 'codex review', async: false },
      { source: 'codex', action: 'run', value: 'Has prompt', text: 'Has prompt', async: false },
      { source: 'codex', action: 'run', value: 'Dash prompt', text: 'Dash prompt', async: false },
    ])
    expect(cliSubagentCallsOf('A2=$(paseo run --title "Truncated" "Unclosed')).toEqual([
      { source: 'paseo', action: 'run', value: 'Unclosed', text: 'Unclosed', title: 'Truncated', async: false },
    ])
    expect(cliSubagentCallsOf('echo `codex unclosed')).toEqual([])
    expect(cliSubagentCallsOf('codex resume && echo $(')).toEqual([])
    expect(cliSubagentCallsOf('A="$(paseo run "a; b")"')).toEqual([
      { source: 'paseo', action: 'run', value: 'a; b', text: 'a; b', async: false },
    ])
    expect(cliSubagentCallsOf('A="$(paseo run "unclosed')).toEqual([
      { source: 'paseo', action: 'run', value: 'unclosed', text: 'unclosed', async: false },
    ])
    expect(cliSubagentCallsOf([
      'cat <<\'EOF\' > note.txt',
      'codex exec "inside heredoc"',
      'paseo run "also ignored"',
      'EOF',
      'cat <<-END # heredoc with comment',
      '\tcodex exec "indented heredoc"',
      '\tEND',
      'cat <<< "codex exec here-string"',
      'cat << "DONE" && echo "after \\"quoted\\" <<FAKE"',
      'codex exec "second heredoc"',
      'DONE',
      'codex exec "real after heredoc"',
    ].join('\n'))).toEqual([
      { source: 'codex', action: 'run', value: 'real after heredoc', text: 'real after heredoc', async: false },
    ])
    expect(cliSubagentCallsOf(`A=${'\\a'.repeat(30)} codex exec "fast"`)).toEqual([
      { source: 'codex', action: 'run', value: 'fast', text: 'fast', async: false },
    ])
    expect(cliSubagentCallsOf(`env A=${'"a"'.repeat(30)} codex exec "fast2"`)).toEqual([
      { source: 'codex', action: 'run', value: 'fast2', text: 'fast2', async: false },
    ])
    expect(cliSubagentCallsOf('cat <<EOF\ncodex exec "unterminated"')).toEqual([])
    expect(cliSubagentCallsOf('cat <<\'\' \ncodex exec "empty"')).toEqual([
      { source: 'codex', action: 'run', value: 'empty', text: 'empty', async: false },
    ])
  })

  it('extracts outputs, task markers, labels, and catalog payloads cleanly', () => {
    expect(codexOutputOf(`Command exited with code 0.\n\nCommand output:\nmodel: gpt-6.2-sol\nsession id: ${UUID_A}\ntokens used\n12,345`)).toEqual({
      sessionId: UUID_A,
      model: 'gpt-6.2-sol',
      tokens: 12345,
      exitCode: 0,
    })
    expect(codexOutputOf(`{"type":"thread.started","thread_id":"${UUID_B}"}`)).toEqual({ sessionId: UUID_B })
    expect(codexOutputOf('Process exited with code 1\n[exit code: 0]')).toEqual({ exitCode: 0 })
    expect(codexOutputOf('Chunk ID: 1\nProcess exited with code 2')).toEqual({ exitCode: 2 })
    expect(codexOutputOf('Command exited with code 99999999999999999999.')).toEqual({})
    expect(codexSessionIdsOf(`session id: ${UUID_A}\n{"thread_id":"${UUID_B}"}`)).toEqual([UUID_A, UUID_B])
    expect(claudeCliOutputOf(`{"session_id":"${UUID_A}"}\n[exit code: 0]`)).toEqual({ sessionId: UUID_A, exitCode: 0 })
    expect(cliSubagentOutputOf('claude', 'plain output')).toEqual({})
    expect(cliSubagentSessionIdOf('codex', undefined)).toBeUndefined()
    expect(cliSubagentSessionIdOf('codex', 'bad id with spaces')).toBeUndefined()
    expect(cliSubagentSessionIdOf('codex', UUID_A)).toBe(`ext:codex:${UUID_A}`)

    expect(antigravityTaskStartOf('Tool is running as a background task with task id: c/task-1')).toBe('c/task-1')
    expect(antigravityTaskFinishOf('Task id "c/task-1" finished with result:\nOK\nLog: file:///x.log\n</SYSTEM_MESSAGE>')).toEqual({
      taskId: 'c/task-1',
      body: 'OK',
    })
    expect(antigravityTaskFinishOf('no match')).toBeUndefined()

    expect(cliSubagentLabelOf({ source: 'codex', action: 'run', value: 'v', text: '', async: false }, 'Explicit')).toBe('Explicit')
    expect(cliSubagentLabelOf({ source: 'codex', action: 'run', value: 'v', text: '', title: 'FromOut', async: false })).toBe('FromOut')
    expect(cliSubagentLabelOf({ source: 'codex', action: 'run', value: 'v', text: 'First line\nSecond', async: false })).toBe('First line')
    expect(cliSubagentLabelOf({ source: 'codex', action: 'run', value: 'v', text: '', async: false })).toBe('codex run')

    expect(cliSubagentTaskOf('read', { command: 'codex exec "x"' }, 1)).toBeUndefined()
    expect(cliSubagentTaskOf('bash', {}, 1)).toBeUndefined()
    expect(cliSubagentTaskOf('bash', { cmd: 'echo hi' }, 1)).toBeUndefined()
    const task = cliSubagentTaskOf('exec_command', { cmd: `codex exec resume ${UUID_A} "Fix"` }, 10)
    expect(task).toEqual({ source: 'codex', resumeId: UUID_A, dispatchedAt: 10, label: 'Fix' })
    expect(cliSubagentCatalogOf(task!, 'done')).toMatchObject({
      childId: `ext:codex:${UUID_A}`,
      dispatchedAt: 10,
      mode: 'external',
      origin: 'cli',
      provider: 'codex',
    })
    expect(cliSubagentCatalogOf({ source: 'codex', dispatchedAt: 10, label: 'x' }, 'no id')).toBeUndefined()
    const chained = cliSubagentTasksOf('bash', { command: 'codex exec "One" && claude -p "Two" && codex exec "Three"' }, 20)
    expect(cliSubagentCatalogsOf(chained, `session id: ${UUID_A}\n{"session_id":"${UUID_B}"}\n`)).toMatchObject([
      { childId: `ext:codex:${UUID_A}`, label: 'One', origin: 'cli' },
      { childId: `ext:claude:${UUID_B}`, label: 'Two', origin: 'cli' },
    ])
    expect(cliSubagentCatalogsOf(cliSubagentTasksOf('bash', { command: 'claude -p "A" && claude -p "B"' }, 20), 'plain')).toEqual([])

    expect(paseoText('Chunk ID: 1\nOutput:\n{"agentId":"a1"}\n[exit code: 0]')).toBe('{"agentId":"a1"}')
    expect(paseoResult('a1  completed')).toEqual({ agentId: 'a1', status: 'completed' })
    expect(paseoResult('plain')).toBeNull()
  })
})

describe('discovered CLI subagent topology and cache persistence', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('merges discovered catalog edges without forcing paseo orchestrator and rejects cycles or cross-host links', () => {
    const parent: DiscoveredExternalSession = {
      ref: '/p',
      meta: { id: 'ext:antigravity:parent-1', createdAt: 10, updatedAt: 20, fidelity: 'full', cotFidelity: 'plaintext', title: 'Parent' },
    }
    const child: DiscoveredExternalSession = {
      ref: '/c',
      meta: { id: `ext:codex:${UUID_A}`, createdAt: 15, updatedAt: 25, fidelity: 'full', cotFidelity: 'summary' },
    }
    const bareChild: DiscoveredExternalSession = {
      ref: '/b',
      meta: { id: `ext:codex:${UUID_B}`, createdAt: 16, updatedAt: 26, fidelity: 'full', cotFidelity: 'summary' },
    }
    const nativeChild: DiscoveredExternalSession = {
      ref: '/n',
      meta: { id: 'ext:claude:agent-1', createdAt: 17, updatedAt: 27, fidelity: 'full', cotFidelity: 'plaintext', origin: 'subagent', parentSession: 'ext:claude:other-parent' },
    }
    const remoteChild: DiscoveredExternalSession = {
      ref: '/rc',
      meta: { id: `ext:codex@citrus:${UUID_B}`, createdAt: 15, updatedAt: 25, fidelity: 'full', cotFidelity: 'summary', hostId: 'citrus', hostLabel: 'Citrus' },
    }
    const topology = mergeTopology([parent, child, bareChild, nativeChild, remoteChild], undefined, [], [
      { parentId: parent.meta.id, childId: child.meta.id, dispatchedAt: 12, label: 'Phase 1A', provider: 'codex', model: 'gpt-6.2-sol' },
      { parentId: parent.meta.id, childId: bareChild.meta.id },
      { parentId: parent.meta.id, childId: nativeChild.meta.id },
      { parentId: child.meta.id, childId: parent.meta.id },
      { parentId: parent.meta.id, childId: remoteChild.meta.id },
      { parentId: parent.meta.id, childId: 'ext:codex:missing' },
    ])
    expect(topology.familyOf(parent.meta.id)?.map(row => row.id)).toEqual([parent.meta.id, child.meta.id, bareChild.meta.id])
    expect(topology.familyOf(child.meta.id)?.map(row => row.id)).toEqual([parent.meta.id, child.meta.id, bareChild.meta.id])
    expect(topology.overlays.get(child.meta.id)).toEqual({ parentSession: parent.meta.id, title: 'Phase 1A' })
    expect(topology.delegationsOf(parent.meta.id)).toEqual([
      {
        version: 3,
        childId: child.meta.id,
        childCreatedAt: 15,
        dispatchedAt: 12,
        mode: 'external',
        origin: 'cli',
        name: 'Phase 1A',
        label: 'Phase 1A',
        provider: 'codex',
        model: 'gpt-6.2-sol',
      },
      {
        version: 3,
        childId: bareChild.meta.id,
        childCreatedAt: 16,
        dispatchedAt: 16,
        mode: 'external',
        origin: 'cli',
        name: bareChild.meta.id,
        label: bareChild.meta.id,
      },
    ])
    const overlaid = overlaySession({
      id: child.meta.id,
      title: 'Fallback',
      updatedAt: 25,
      blank: false,
      timeline: null,
      activity: null,
      signature: 's',
      source: 'codex',
    }, topology.overlays.get(child.meta.id)!)
    expect(overlaid.parentSession).toBe(parent.meta.id)
    expect(overlaid.origin).toBe('subagent')
    expect(overlaid.orchestrator).toBeUndefined()
  })

  it('persists discovered subagentCatalog edges in external-cache and reloads them into ExternalCorpus topology', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-ctx-cli-cache-'))
    dirs.push(dir)
    STORAGE_DIR.value = dir

    const parentMeta: DiscoveredExternalSession = {
      ref: '/ag/parent',
      meta: { id: 'ext:antigravity:parent-1', createdAt: 100, updatedAt: 200, fidelity: 'full', cotFidelity: 'plaintext', title: 'Main' },
    }
    const childMeta: DiscoveredExternalSession = {
      ref: '/codex/child',
      meta: { id: `ext:codex:${UUID_A}`, createdAt: 110, updatedAt: 180, fidelity: 'full', cotFidelity: 'summary' },
    }
    const agEvents: CanonicalEvent[] = [
      { seq: 0, timestamp: 100, type: 'user/message', data: { content: [{ type: 'text', text: 'Go' }] } },
      {
        seq: 1,
        timestamp: 110,
        type: 'subagent/catalog',
        data: { version: 3, childId: childMeta.meta.id, childCreatedAt: 110, dispatchedAt: 110, mode: 'external', label: 'Codex Sub', provider: 'codex', model: 'gpt-6.2-sol' },
      },
      {
        seq: 2,
        timestamp: 111,
        type: 'subagent/catalog',
        data: { version: 3, childId: childMeta.meta.id, childCreatedAt: 110, mode: 'external', name: 'Duplicate' },
      },
      {
        seq: 3,
        timestamp: 112,
        type: 'subagent/catalog',
        data: { version: 3, childId: 'ext:codex:missing-child', mode: 'external' },
      },
      {
        seq: 4,
        timestamp: 113,
        type: 'subagent/catalog',
        data: { version: 3, childId: 'not-external', mode: 'one-shot' },
      },
      ...Array.from({ length: 260 }, (_, idx): CanonicalEvent => ({
        seq: 5 + idx,
        timestamp: 120 + idx,
        type: 'subagent/catalog',
        data: { version: 3, childId: `ext:codex:bulk-${idx}`, childCreatedAt: 120 + idx, mode: 'external', name: `B${idx}` },
      })),
    ]
    const agAdapter: HarnessAdapter = {
      harness: 'antigravity',
      version: 3,
      discover: async () => [parentMeta],
      stat: async () => ({ revision: 'rev-p1' }),
      readEvents: async () => ({ revision: 'rev-p1', events: agEvents }),
      readContent: async () => null,
    }
    const codexAdapter: HarnessAdapter = {
      harness: 'codex',
      version: 2,
      discover: async () => [childMeta],
      stat: async () => ({ revision: 'rev-c1' }),
      readEvents: async () => ({
        revision: 'rev-c1',
        events: [{ seq: 0, timestamp: 110, type: 'user/message', data: { content: [{ type: 'text', text: 'Work' }] } }],
      }),
      readContent: async () => null,
    }

    const registry = new ExternalRegistry({})
    registry.register(agAdapter)
    registry.register(codexAdapter)
    let changes = 0
    const corpus = new ExternalCorpus(registry, makeColdReadGate(), {}, () => undefined, () => { changes++ })
    const initial = await corpus.read()
    expect(initial?.sessions).toHaveLength(2)
    await vi.waitFor(() => { expect(changes).toBeGreaterThanOrEqual(2) })
    const afterFold = await corpus.read()
    const childRow = afterFold?.sessions.find(session => session.id === childMeta.meta.id)
    expect(childRow?.parentSession).toBe(parentMeta.meta.id)
    expect(childRow?.origin).toBe('subagent')
    expect((await corpus.familyOf(childMeta.meta.id))?.map(row => row.id)).toEqual([parentMeta.meta.id, childMeta.meta.id])
    corpus.dispose()

    const corpusCold = new ExternalCorpus(registry, makeColdReadGate(), {}, () => undefined)
    expect((await corpusCold.familyOf(childMeta.meta.id))?.map(row => row.id)).toEqual([parentMeta.meta.id, childMeta.meta.id])
    expect((await corpusCold.topology([childMeta.meta.id]))?.overlays.get(childMeta.meta.id)?.parentSession).toBe(parentMeta.meta.id)
    corpusCold.dispose()

    const corpusAborted = new ExternalCorpus(registry, makeColdReadGate(), {}, () => undefined)
    const pendingTopology = corpusAborted.topology([childMeta.meta.id])
    corpusAborted.dispose()
    expect(await pendingTopology).toBeUndefined()

    const corpusWarm = new ExternalCorpus(registry, makeColdReadGate(), {}, () => undefined)
    const warm = await corpusWarm.read()
    expect(warm?.pending).toBe(0)
    expect(warm?.sessions.find(session => session.id === childMeta.meta.id)?.parentSession).toBe(parentMeta.meta.id)
    expect((await corpusWarm.familyOf(parentMeta.meta.id))?.map(row => row.id)).toEqual([parentMeta.meta.id, childMeta.meta.id])
    corpusWarm.dispose()

    const { readdir, readFile, writeFile } = await import('node:fs/promises')
    const cacheDir = join(dir, 'external-cache')
    for (const file of await readdir(cacheDir)) {
      const full = join(cacheDir, file)
      const parsed = JSON.parse(await readFile(full, 'utf8')) as Record<string, { materialization?: { values?: Record<string, unknown> } }>
      for (const [id, entry] of Object.entries(parsed)) {
        if (id === parentMeta.meta.id && entry.materialization?.values !== undefined) {
          entry.materialization.values.subagentCatalog = [{ bad: true }, { childId: 'not-ext' }, { childId: 'ext:paseo:stub-1' }]
        }
        if (id === childMeta.meta.id && entry.materialization?.values !== undefined) {
          entry.materialization.values.subagentCatalog = [{ bad: true }, { childId: 'not-ext' }]
        }
      }
      parsed['ext:codex:corrupt'] = { materialization: { values: {} } }
      await writeFile(full, JSON.stringify(parsed))
    }
    const corpusFiltered = new ExternalCorpus(registry, makeColdReadGate(), {}, () => undefined)
    expect(await corpusFiltered.topology(['ext:paseo:stub-1'])).toBeDefined()
    const filtered = await corpusFiltered.read()
    expect(filtered?.sessions.find(session => session.id === childMeta.meta.id)?.parentSession).toBeUndefined()
    corpusFiltered.dispose()
    registry.dispose()
  })
})
