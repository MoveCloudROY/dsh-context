import {
  useEffect, useId, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement,
} from 'react'
import {
  DEFAULT_DOCK_WIDTH, MAX_DOCK_WIDTH, MIN_DOCK_WIDTH, useAgentToolsState,
  type AgentDockHandle, type DockTargetHint,
} from '../agentDock'
import { openPluginSettings, type ClientCtx } from '../dshFaces'
import type { Translate } from '../i18n'
import {
  IconCheck, IconChevronDown, IconClose, IconNewChat, IconOpenExternal, IconPlus, IconSparkle,
} from '../primitives'
import type { ContextSettings } from '../settings'
import { useEscapeClose } from './escapeClose'

interface AgentDockToggleButtonProps {
  dock: AgentDockHandle
  t: Translate
  defaultTarget?: DockTargetHint
  className?: string
}

export function AgentDockToggleButton({ dock, t, defaultTarget, className }: AgentDockToggleButtonProps): ReactElement | null {
  if (!dock.canDock) return null
  return (
    <button
      type="button"
      className={
        'lc-ov-settings lc-agent-dock-toggle'
        + (dock.open ? ' lc-agent-dock-toggle-on' : '')
        + (className ? ` ${className}` : '')
      }
      title={t('agent.dock.toggleTip')}
      aria-pressed={dock.open}
      aria-expanded={dock.open}
      onClick={() => { dock.toggleDock(defaultTarget) }}
    >
      <IconSparkle size={13} />
      <span>{t('agent.dock.toggle')}</span>
      {dock.anyRunning && !dock.open && (
        <span className="lc-agent-dock-dot" aria-label={t('agent.dock.running')} />
      )}
    </button>
  )
}

interface AgentDockPanelProps {
  dock: AgentDockHandle
  ctx: ClientCtx
  settings: ContextSettings
  t: Translate
  defaultTarget?: DockTargetHint
  onQuoteCurrent?: () => void
}

export function AgentDockPanel({
  dock, ctx, settings, t, defaultTarget, onQuoteCurrent,
}: AgentDockPanelProps): ReactElement | null {
  const { toolsEnabled, writable } = useAgentToolsState(settings)
  const [menuOpen, setMenuOpen] = useState(false)
  const [enabling, setEnabling] = useState(false)
  const menuWrapRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const menuId = useId()
  const menuActive = menuOpen && dock.open

  useEscapeClose(menuActive, () => { setMenuOpen(false) }, false)

  useEffect(() => {
    if (!dock.open) {
      setMenuOpen(false)
      dragCleanupRef.current?.()
    }
  }, [dock.open])

  useEffect(() => {
    if (!menuActive) return undefined
    const outside = (event: PointerEvent): void => {
      if (!menuWrapRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => { document.removeEventListener('pointerdown', outside) }
  }, [menuActive])

  useEffect(() => () => { dragCleanupRef.current?.() }, [])

  if (!dock.canDock || !dock.open) return null

  const { SessionProvider, renderSlot } = dock.host
  const activeItem = dock.sessions.find(item => item.id === dock.activeSessionId)
  const activeLabel = activeItem !== undefined && activeItem.label !== ''
    ? activeItem.label
    : t('agent.dock.untitled')

  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const target = event.currentTarget
    const pointerId = event.pointerId
    const startX = event.clientX
    const startWidth = dock.width
    try { target.setPointerCapture(pointerId) } catch {}
    const onMove = (moveEvent: PointerEvent): void => {
      dock.setWidth(startWidth + (startX - moveEvent.clientX))
    }
    const stop = (): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      try { target.releasePointerCapture(pointerId) } catch {}
      dragCleanupRef.current = null
    }
    dragCleanupRef.current?.()
    dragCleanupRef.current = stop
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  const onResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      dock.setWidth(dock.width + 24)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      dock.setWidth(dock.width - 24)
    }
  }

  const enableTools = async (): Promise<void> => {
    if (!writable) {
      openPluginSettings(ctx)
      return
    }
    setEnabling(true)
    try {
      const ok = await settings.set('agentTools', 'on')
      if (ok && settings.agentTools() === 'on') dock.upgradeDraftForTools()
    } catch {}
    setEnabling(false)
  }

  return (
    <>
      <div className="lc-agent-dock-backdrop" aria-hidden="true" onClick={dock.closeDock} />
      <div
        className="lc-agent-dock-handle"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('agent.dock.resize')}
        aria-valuemin={MIN_DOCK_WIDTH}
        aria-valuemax={MAX_DOCK_WIDTH}
        aria-valuenow={dock.width}
        onPointerDown={startResize}
        onDoubleClick={() => { dock.setWidth(DEFAULT_DOCK_WIDTH) }}
        onKeyDown={onResizeKeyDown}
      />
      <aside
        className="lc-agent-dock"
        style={{ '--lc-dock-w': `${dock.width}px` } as CSSProperties}
        aria-label={t('agent.dock.title')}
      >
        <header className="lc-agent-dock-head" data-window-drag>
          <button
            type="button"
            className="lc-agent-dock-btn lc-agent-dock-back"
            onClick={dock.closeDock}
          >
            <span aria-hidden="true">‹</span>
            <span>{t('agent.dock.back')}</span>
          </button>

          <div className="lc-agent-dock-switcher" ref={menuWrapRef}>
            <button
              type="button"
              className="lc-agent-dock-select"
              title={t('agent.dock.sessions')}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              onClick={() => { setMenuOpen(prev => !prev) }}
            >
              {activeItem?.running === true && (
                <span className="lc-agent-dock-dot" aria-label={t('agent.dock.running')} />
              )}
              <span className="lc-agent-dock-select-label">{activeLabel}</span>
              <IconChevronDown size={12} />
            </button>
            {menuOpen && (
              <div id={menuId} className="lc-agent-dock-menu" role="menu" aria-label={t('agent.dock.sessions')}>
                {dock.sessions.map((item) => {
                  const selected = item.id === dock.activeSessionId
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      className={'lc-agent-dock-menu-item' + (selected ? ' lc-agent-dock-menu-on' : '')}
                      onClick={() => {
                        setMenuOpen(false)
                        dock.selectSession(item.id)
                      }}
                    >
                      {item.running && <span className="lc-agent-dock-dot" aria-hidden="true" />}
                      <span className="lc-agent-dock-menu-text">
                        {item.label !== '' ? item.label : t('agent.dock.untitled')}
                      </span>
                      {selected && <IconCheck size={12} />}
                    </button>
                  )
                })}
                {dock.sessions.length > 0 && <div className="lc-agent-dock-menu-sep" role="separator" />}
                <button
                  type="button"
                  role="menuitem"
                  className="lc-agent-dock-menu-item lc-agent-dock-menu-new"
                  disabled={dock.busy}
                  onClick={() => {
                    setMenuOpen(false)
                    void dock.openNewSession(defaultTarget)
                  }}
                >
                  <IconNewChat size={13} />
                  <span>{t('agent.dock.newChat')}</span>
                </button>
              </div>
            )}
          </div>

          <div className="lc-agent-dock-actions">
            {onQuoteCurrent !== undefined && (
              <button
                type="button"
                className="lc-agent-dock-btn lc-agent-dock-quote"
                title={t('agent.dock.quoteCurrentTip')}
                aria-label={t('agent.dock.quoteCurrent')}
                disabled={dock.busy}
                onClick={onQuoteCurrent}
              >
                <IconPlus size={12} />
                <span>{t('agent.dock.quoteCurrent')}</span>
              </button>
            )}
            <button
              type="button"
              className="lc-agent-dock-icon"
              title={t('agent.dock.newChat')}
              aria-label={t('agent.dock.newChat')}
              disabled={dock.busy}
              onClick={() => { void dock.openNewSession(defaultTarget) }}
            >
              <IconNewChat size={14} />
            </button>
            <button
              type="button"
              className="lc-agent-dock-icon"
              title={t('agent.dock.popOut')}
              aria-label={t('agent.dock.popOut')}
              disabled={dock.activeSessionId === null}
              onClick={dock.popOutToMain}
            >
              <IconOpenExternal size={14} />
            </button>
            <button
              type="button"
              className="lc-agent-dock-icon"
              title={t('agent.dock.close')}
              aria-label={t('agent.dock.close')}
              onClick={dock.closeDock}
            >
              <IconClose size={14} />
            </button>
          </div>
        </header>

        {!toolsEnabled && !dock.toolsBannerDismissed && (
          <div className="lc-agent-dock-banner" role="note">
            <span className="lc-agent-dock-banner-text">{t('agent.dock.toolsOff')}</span>
            <div className="lc-agent-dock-banner-actions">
              <button
                type="button"
                className="lc-agent-dock-btn lc-agent-dock-btn-primary"
                disabled={enabling}
                onClick={() => { void enableTools() }}
              >
                {t(writable ? 'agent.dock.enableTools' : 'agent.openSettings')}
              </button>
              <button
                type="button"
                className="lc-agent-dock-icon lc-agent-dock-icon-sm"
                title={t('agent.dock.dismiss')}
                aria-label={t('agent.dock.dismiss')}
                onClick={dock.dismissToolsBanner}
              >
                <IconClose size={12} />
              </button>
            </div>
          </div>
        )}

        {dock.failed && (
          <div className="lc-agent-dock-error" role="alert">
            <span>{t('agent.failed')}</span>
            <button
              type="button"
              className="lc-agent-dock-icon lc-agent-dock-icon-sm"
              title={t('agent.dock.dismiss')}
              aria-label={t('agent.dock.dismiss')}
              onClick={dock.clearError}
            >
              <IconClose size={12} />
            </button>
          </div>
        )}

        <div className="lc-agent-dock-body">
          {dock.reference !== null && dock.activeSessionId !== null && SessionProvider !== undefined && renderSlot !== undefined ? (
            <div className="lc-agent-dock-chat" key={dock.activeSessionId}>
              <SessionProvider session={dock.reference}>
                {renderSlot(dock.slotName, { onWorkspaceSelected: dock.handleWorkspaceSelected })}
              </SessionProvider>
            </div>
          ) : (
            <div className="lc-agent-dock-status" role="status" aria-busy={dock.busy || undefined}>
              {dock.busy ? t('agent.dock.starting') : t('agent.failed')}
            </div>
          )}
        </div>
      </aside>
    </>
  )
}
