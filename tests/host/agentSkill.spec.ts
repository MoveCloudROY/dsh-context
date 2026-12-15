import { Context } from '@deepseek-ai/cordis'
import { expect, test, vi } from 'vitest'
import {
  DIAGNOSTIC_SKILL_CONTENT,
  DIAGNOSTIC_SKILL_DESCRIPTION,
  DIAGNOSTIC_SKILL_NAME,
  DIAGNOSTIC_SKILL_WHEN_TO_USE,
  registerDiagnosticSkill,
} from '../../src/host/agent/diagnosticSkill'

test('registers the runtime diagnostic skill through Cordis and releases it once', () => {
  const ctx = new Context()
  const dispose = vi.fn()
  const registry = { register: vi.fn(() => dispose) }
  ctx.provide('skills', registry)

  const release = registerDiagnosticSkill(ctx)
  expect(registry.register).toHaveBeenCalledExactlyOnceWith({
    name: 'dsh-context-diagnose',
    description: DIAGNOSTIC_SKILL_DESCRIPTION,
    whenToUse: DIAGNOSTIC_SKILL_WHEN_TO_USE,
    source: 'runtime',
    content: DIAGNOSTIC_SKILL_CONTENT,
    invocation: { modelInvocable: true, userInvocable: true },
  })
  expect(registry.register.mock.contexts[0]).toBe(registry)
  expect(dispose).not.toHaveBeenCalled()
  release()
  release()
  expect(dispose).toHaveBeenCalledTimes(1)
})

test('provides routing cues and progressive, evidence-based diagnostic instructions', () => {
  expect(DIAGNOSTIC_SKILL_NAME).toBe('dsh-context-diagnose')
  expect(DIAGNOSTIC_SKILL_DESCRIPTION).toMatch(/^.{1,159}$/)
  expect(DIAGNOSTIC_SKILL_WHEN_TO_USE).toMatch(/audit.*step.*finding.*compare/)
  expect(DIAGNOSTIC_SKILL_CONTENT).toMatch(
    /context_list_sessions[\s\S]*context_diagnose_session[\s\S]*context_inspect_evidence/,
  )
  for (const topic of ['cache hit rate', 'rework loops', 'plan drift', 'unused', 'reloads', 'serial waits', 'review and fix']) {
    expect(DIAGNOSTIC_SKILL_CONTENT).toContain(topic)
  }
  for (const detail of ['tokens, cost, and time', '`sessionId`', '`step`', '`seq`', '`childSessionId`',
    'immediate session recovery', '`AGENTS.md`', '`SKILL.md`', 'Ask before changing workspace files']) {
    expect(DIAGNOSTIC_SKILL_CONTENT).toContain(detail)
  }
})

test('prefers the looked-up service and preserves the receiver for both lookups', () => {
  const registry = { register: vi.fn(() => vi.fn()) }
  const fallback = { register: vi.fn() }
  const ctx = { get: vi.fn(() => registry), skills: fallback }

  registerDiagnosticSkill(ctx as unknown as Context)()
  expect(ctx.get).toHaveBeenCalledExactlyOnceWith('skills')
  expect(ctx.get.mock.contexts[0]).toBe(ctx)
  expect(registry.register.mock.contexts[0]).toBe(registry)
  expect(fallback.register).not.toHaveBeenCalled()
})

test.each([
  {},
  { get: () => null },
  { get: () => ({ register: 'invalid' }) },
  { get: () => { throw new Error('Lookup failed') } },
])('uses a direct service when lookup is unavailable', (lookup) => {
  const dispose = vi.fn()
  const skills = { register: vi.fn(() => dispose) }
  const ctx = { ...lookup, skills } as unknown as Context

  registerDiagnosticSkill(ctx)()
  expect(skills.register).toHaveBeenCalledTimes(1)
  expect(skills.register.mock.contexts[0]).toBe(skills)
  expect(dispose).toHaveBeenCalledTimes(1)
})

test.each([
  {},
  { skills: { register: false } },
  { get skills(): unknown { throw new Error('Service access failed') } },
  { skills: { register: () => { throw new Error('Registration failed') } } },
  { skills: { register: () => null } },
])('returns a safe disposer on an absent or unusable service', (ctx) => {
  const release = registerDiagnosticSkill(ctx as unknown as Context)
  expect(release).not.toThrow()
  expect(release).not.toThrow()
})

test('contains disposal failures and guards against reentrant disposal', () => {
  const dispose = vi.fn(() => {
    release()
    throw new Error('Disposal failed')
  })
  const ctx = { skills: { register: () => dispose } } as unknown as Context
  const release = registerDiagnosticSkill(ctx)

  expect(release).not.toThrow()
  expect(release).not.toThrow()
  expect(dispose).toHaveBeenCalledTimes(1)
})
