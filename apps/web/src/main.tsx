import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { Analytics } from '@vercel/analytics/react'
import App from './App.tsx'
import './index.css'

// index.html has the element
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
    {/* Production only: nothing is loaded or sent in local dev or tests */}
    {import.meta.env.PROD && <Analytics />}
  </StrictMode>
)
