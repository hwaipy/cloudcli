import React from 'react'
import ReactDOM from 'react-dom/client'
import { scan } from 'react-scan'

import { startPerformanceDiagnostics } from '@/shared/performanceDiagnostics'
import { registerApplicationResources } from '@/modules/app-updates'
import App from '@/App'
import '@/index.css'
import 'katex/dist/katex.min.css'

// Initialize i18n
import '@/modules/i18n'

// React Scan is a render-diagnostics overlay, and an expensive one: measured on
// this app it roughly halves the dev frame rate, adds ~14 MB of heap and injects
// a few thousand DOM nodes of its own. It is worth all of that while hunting a
// render bug and worth none of it the rest of the time, so it is opt-in —
// `localStorage.setItem('react-scan', 'on')` and reload.
scan({ enabled: import.meta.env.DEV && localStorage.getItem('react-scan') === 'on' })

// Bounded, local-only diagnostics; inspect with window.cloudcliPerformance.snapshot().
const diagnostics = startPerformanceDiagnostics();
Object.assign(window, { cloudcliPerformance: diagnostics });
if (import.meta.hot) import.meta.hot.dispose(() => diagnostics.stop());

// Public resource caching is separate from account-scoped conversation storage.
registerApplicationResources();

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Unable to mount the app: #root is missing from the document')
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
