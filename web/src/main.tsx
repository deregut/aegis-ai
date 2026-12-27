import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import './styles.css';
import { applyTheme } from './lib/theme';

applyTheme();

// After a redeploy the service worker swaps in the new version in the background.
// Reload once when it takes over, so the page never keeps running the old build,
// and look for a new version every minute while the app is open.
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) {
      reloaded = true;
      window.location.reload();
    }
  });
  setInterval(() => navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {}), 60_000);
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);
