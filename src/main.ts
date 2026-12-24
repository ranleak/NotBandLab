import './styles.css';
import { App } from './app';

const app = new App();
(window as unknown as { __notbandlab?: App }).__notbandlab = app;
void app.init();

// Offline: cache built assets after first load (production only).
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => undefined);
  });
}
