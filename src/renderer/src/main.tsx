import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './styles/global.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider } from 'react-redux'
import App from './App'
import { RendererErrorBoundary } from './components/RendererErrorBoundary'
import { store } from './store'

const root = document.getElementById('root')

if (!root) {
  throw new Error('ARX renderer root was not found.')
}

createRoot(root).render(
  <StrictMode>
    <Provider store={store}>
      <RendererErrorBoundary>
        <App />
      </RendererErrorBoundary>
    </Provider>
  </StrictMode>
)
