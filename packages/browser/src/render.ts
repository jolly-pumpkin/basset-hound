// Message rendering (technical design, "Notifications": Rendering): an email's HTML part is
// loaded into a sandboxed page (no JavaScript, network blocked except images from the allowed
// image hosts) and screenshotted at 1280 px, at 375 px, and at 1280 px in dark mode.
import type { Browser } from 'playwright';
import { hostAllowed } from './util.ts';

export interface RenderedMessage { desktop: Buffer; mobile: Buffer; dark: Buffer; blocked: string[] }

export const RENDER_VIEWS = [
  { name: 'desktop', width: 1280, colorScheme: 'light' },
  { name: 'mobile', width: 375, colorScheme: 'light' },
  { name: 'dark', width: 1280, colorScheme: 'dark' },
] as const;

export async function renderMessageHtml(browser: Browser, html: string, o: { imageHosts: readonly string[] }): Promise<RenderedMessage> {
  const shots: Partial<Record<'desktop' | 'mobile' | 'dark', Buffer>> = {};
  const blocked: string[] = [];
  for (const v of RENDER_VIEWS) {
    const ctx = await browser.newContext({ javaScriptEnabled: false, viewport: { width: v.width, height: 800 }, colorScheme: v.colorScheme,
      serviceWorkers: 'block' });
    try {
      await ctx.route('**/*', (route) => {
        const req = route.request();
        let host = '';
        try { host = new URL(req.url()).host; } catch { /* data: */ }
        if (req.url().startsWith('data:')) return route.continue();
        if (req.resourceType() === 'image' && host && hostAllowed(host, o.imageHosts)) return route.continue();
        if (!blocked.includes(req.url())) blocked.push(req.url());
        return route.abort('blockedbyclient');
      });
      const page = await ctx.newPage();
      await page.setContent(html, { waitUntil: 'load', timeout: 10_000 }).catch(() => {});
      shots[v.name] = await page.screenshot({ fullPage: true });
    } finally {
      await ctx.close();
    }
  }
  return { desktop: shots.desktop!, mobile: shots.mobile!, dark: shots.dark!, blocked };
}
