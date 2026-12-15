import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { AuthProvider } from './auth.jsx';
import { App } from './App.jsx';
import './styles.css';
import { enableEvalFreeValidation } from '@collab/shared';

// Before anything validates: no eval probe under the strict Content-Security-Policy (Day 7).
enableEvalFreeValidation();

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
