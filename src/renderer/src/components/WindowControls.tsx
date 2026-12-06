import { styled } from '@linaria/react'
import { Maximize2, Minus, Square, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

const WINDOW_CONTROLS_HEIGHT = 38
const WINDOW_CONTROLS_WIDTH = 138

const ControlActivationArea = styled.div`
  position: fixed;
  top: 0;
  right: 0;
  z-index: 2147483646;
  width: ${WINDOW_CONTROLS_WIDTH}px;
  height: ${WINDOW_CONTROLS_HEIGHT}px;
  background: transparent;
  pointer-events: auto;
  -webkit-app-region: no-drag;
`

const Controls = styled.div`
  position: fixed;
  top: 0;
  right: 0;
  z-index: 2147483647;
  display: flex;
  width: ${WINDOW_CONTROLS_WIDTH}px;
  height: ${WINDOW_CONTROLS_HEIGHT}px;
  overflow: hidden;
  isolation: isolate;
  background: #000;
  opacity: 0;
  transform: translateY(-100%);
  pointer-events: none;
  will-change: transform, opacity;
  transition:
    transform 150ms ease-in-out,
    opacity 150ms ease-in-out;

  &,
  & * {
    -webkit-app-region: no-drag !important;
  }

  &[data-visible='true'] {
    opacity: 1;
    transform: translateY(0);
    pointer-events: auto;
  }
`

const ControlButton = styled.button`
  width: 46px;
  height: 38px;
  display: grid;
  place-items: center;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: #fff;
  transition:
    color 120ms ease,
    background-color 120ms ease;
  -webkit-app-region: no-drag;

  &:hover {
    color: #fff;
    background: #181818;
  }

  &[data-close='true']:hover {
    color: #fff;
    background: #c42b1c;
  }

  &:focus-visible {
    position: relative;
    z-index: 1;
    outline: 2px solid #006efe;
    outline-offset: -2px;
  }
`

interface WindowControlsProps {
  onVisibilityChange: (visible: boolean) => void
}

export function WindowControls({
  onVisibilityChange
}: WindowControlsProps): React.JSX.Element {
  const [visible, setVisible] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const visibleRef = useRef(false)
  const onVisibilityChangeRef = useRef(onVisibilityChange)
  onVisibilityChangeRef.current = onVisibilityChange

  const setControlsVisible = useCallback((next: boolean): void => {
    if (visibleRef.current === next) return
    visibleRef.current = next
    onVisibilityChangeRef.current(next)
    setVisible(next)
  }, [])

  const showControls = useCallback((): void => {
    setControlsVisible(true)
  }, [setControlsVisible])

  const hideControls = useCallback((): void => {
    setControlsVisible(false)
  }, [setControlsVisible])

  useEffect(() => {
    let mounted = true
    let receivedPush = false
    const unsubscribe = window.arxWindow.onMaximizedState((next) => {
      receivedPush = true
      if (mounted) setMaximized(next)
    })
    void window.arxWindow
      .isMaximized()
      .then((next) => {
        if (mounted && !receivedPush) setMaximized(next)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let mounted = true
    let receivedPush = false
    const unsubscribe = window.arxWindow.onControlsRevealState((active) => {
      receivedPush = true
      if (mounted) setControlsVisible(active)
    })
    void window.arxWindow
      .isControlsRevealActive()
      .then((active) => {
        if (mounted && !receivedPush && active) setControlsVisible(true)
      })
      .catch(() => undefined)

    return () => {
      mounted = false
      unsubscribe()
    }
  }, [setControlsVisible])

  useEffect(() => {
    const onPointerMove = (event: PointerEvent): void => {
      const insideControlArea =
        event.clientX >= window.innerWidth - WINDOW_CONTROLS_WIDTH &&
        event.clientY <= WINDOW_CONTROLS_HEIGHT

      if (insideControlArea) {
        setControlsVisible(true)
      } else if (visibleRef.current) {
        setControlsVisible(false)
      }
    }

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    return () => window.removeEventListener('pointermove', onPointerMove)
  }, [setControlsVisible])

  return (
    <>
      <ControlActivationArea
        onPointerEnter={showControls}
        data-window-controls-reveal="true"
        data-window-controls-guard="true"
        aria-hidden="true"
      />
      <Controls
        data-visible={visible}
        onPointerEnter={showControls}
        onPointerLeave={hideControls}
        onPointerDown={(event) => event.stopPropagation()}
        aria-label="Window controls"
      >
        <ControlButton
          type="button"
          title="Minimize"
          aria-label="Minimize"
          onClick={() => window.arxWindow.minimize()}
        >
          <Minus size={15} strokeWidth={1.6} />
        </ControlButton>
        <ControlButton
          type="button"
          title={maximized ? 'Restore' : 'Maximize'}
          aria-label={maximized ? 'Restore' : 'Maximize'}
          onClick={() => window.arxWindow.toggleMaximize()}
        >
          {maximized ? (
            <Maximize2 size={13} strokeWidth={1.6} />
          ) : (
            <Square size={12} strokeWidth={1.6} />
          )}
        </ControlButton>
        <ControlButton
          type="button"
          title="Close"
          aria-label="Close"
          data-close="true"
          onClick={() => window.arxWindow.close()}
        >
          <X size={16} strokeWidth={1.6} />
        </ControlButton>
      </Controls>
    </>
  )
}
