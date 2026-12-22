import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import './styles.css'
import './workspace-theme.css'
import './developer.css'
import './shell.css'
import './navigation-layout.css'
import './interaction-surfaces.css'
import './conversation.css'
import './app-theme.css'
import './browser-panel.css'
import {flushDrafts} from './lib/drafts'

window.nexusFlushDrafts=flushDrafts

if (window.workbenchDesktop) {
  void window.workbenchDesktop.getInfo().then(info => {
    document.documentElement.dataset.desktopPlatform = info.platform
  })
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
