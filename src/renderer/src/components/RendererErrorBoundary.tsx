import {
  Component,
  type ErrorInfo,
  type ReactNode
} from 'react'

interface RendererErrorBoundaryProps {
  children: ReactNode
}

interface RendererErrorBoundaryState {
  failed: boolean
}

export class RendererErrorBoundary extends Component<
  RendererErrorBoundaryProps,
  RendererErrorBoundaryState
> {
  state: RendererErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): RendererErrorBoundaryState {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('ARX renderer recovered from an unexpected error.', error, info)
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children

    return (
      <main className="renderer-recovery" role="alert">
        <section className="renderer-recovery__card">
          <div className="renderer-recovery__mark" aria-hidden="true">A</div>
          <h1>ARX needs to reload this view</h1>
          <p>Your wallet process is still running. Reloading restores the interface.</p>
          <button type="button" onClick={() => window.location.reload()}>
            Reload ARX
          </button>
        </section>
      </main>
    )
  }
}
