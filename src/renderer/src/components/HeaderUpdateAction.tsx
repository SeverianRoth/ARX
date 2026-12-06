import { styled } from '@linaria/react'
import { useEffect, useRef, useState } from 'react'
import type { ARXAppUpdateState } from '../../../shared/update'
import { isReadyToRestartForUpdate } from '../features/update/updatePresentation'

const UpdateButton = styled.button`
  min-width: 78px;
  height: 34px;
  padding: 0 16px;
  border: 0;
  border-radius: 9px;
  color: #fff;
  background: #006efe;
  font-size: 12px;
  font-weight: 650;
  -webkit-app-region: no-drag;
  transition:
    background-color 120ms ease,
    box-shadow 120ms ease,
    opacity 120ms ease;

  &:hover:not(:disabled) {
    background: #1680ff;
    box-shadow: 0 0 18px rgb(0 110 254 / 32%);
  }

  &:active:not(:disabled) {
    background: #005fdc;
  }

  &:disabled {
    cursor: wait;
    opacity: 0.76;
  }

  &:focus-visible {
    outline: 2px solid #fff;
    outline-offset: 2px;
  }
`

export function HeaderUpdateAction(): React.JSX.Element | null {
  const [updateState, setUpdateState] =
    useState<ARXAppUpdateState | null>(null)
  const [updateRequested, setUpdateRequested] = useState(false)
  const mountedRef = useRef(true)
  const stateSeqRef = useRef(0)
  const updateReady = isReadyToRestartForUpdate(updateState)

  useEffect(() => {
    mountedRef.current = true
    let receivedPush = false
    const unsubscribe = window.arxUpdate.onState((state) => {
      receivedPush = true
      stateSeqRef.current += 1
      if (mountedRef.current) setUpdateState(state)
    })
    void window.arxUpdate
      .getState()
      .then((state) => {
        if (mountedRef.current && !receivedPush) setUpdateState(state)
      })
      .catch(() => undefined)
    return () => {
      mountedRef.current = false
      unsubscribe()
    }
  }, [])

  if (!updateReady && !updateRequested) return null

  const applyUpdate = (): void => {
    const seq = ++stateSeqRef.current
    setUpdateRequested(true)
    void window.arxUpdate.restartAndInstall().catch(() => {
      if (mountedRef.current) setUpdateRequested(false)
      void window.arxUpdate
        .getState()
        .then((state) => {
          if (mountedRef.current && stateSeqRef.current === seq) {
            setUpdateState(state)
          }
        })
        .catch(() => undefined)
    })
  }

  return (
    <UpdateButton
      type="button"
      title={
        updateState?.availableVersion
          ? `Update ARX to ${updateState.availableVersion}`
          : 'Update ARX'
      }
      aria-label={
        updateState?.availableVersion
          ? `Update ARX to ${updateState.availableVersion}`
          : 'Update ARX'
      }
      disabled={updateRequested}
      onClick={applyUpdate}
    >
      {updateRequested ? 'Updating…' : 'Update'}
    </UpdateButton>
  )
}
