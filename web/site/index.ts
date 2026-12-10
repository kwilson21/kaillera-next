import { mountSiteChrome } from './site-chrome.ts';

export { mountSiteChrome, type SiteChromeHandle, type SiteChromeOptions } from './site-chrome.ts';

if (typeof document !== 'undefined') {
  const start = (): void => {
    void mountSiteChrome({ doc: document });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
