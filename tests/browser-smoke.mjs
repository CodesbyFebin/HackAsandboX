#!/usr/bin/env node
// Cross-browser smoke test for the built static portal (Chromium, Firefox and WebKit through Playwright).
// Run after `node scripts/build-pages.mjs`. Usage: node tests/browser-smoke.mjs [chromium,firefox,webkit]
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const axeSource = readFileSync(join(root, 'node_modules', 'axe-core', 'axe.min.js'), 'utf8');
const site = join(root, '_site');
const engines = { chromium, firefox, webkit };
const wanted = (process.argv[2] ?? 'chromium,firefox,webkit').split(',').map(s => s.trim()).filter(Boolean);
const routes = ['index.html', 'hackathons/index.html', 'tools/index.html', 'updates/index.html', 'sponsors/index.html', 'repositories/index.html', 'docs/index.html', 'status/index.html'];

if (!existsSync(join(site, 'index.html'))) { console.error('_site is not built; run node scripts/build-pages.mjs first'); process.exit(2); }

let failed = false;
for (const name of wanted) {
  const type = engines[name];
  if (!type) { console.error(`Unknown browser: ${name}`); process.exit(2); }
  let browser;
  try {
    browser = await type.launch();
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    let lastLinks = 0;
    for (const route of routes) {
      const response = await page.goto(pathToFileURL(join(site, route)).href, { waitUntil: 'load' });
      const title = await page.title();
      if (!title) throw Error(`${route}: empty title`);
      if (route === 'index.html' && !/Hackasandbox/i.test(title)) throw Error(`${route}: unexpected title ${JSON.stringify(title)}`);
      const h1 = await page.locator('h1').count();
      if (h1 < 1) throw Error(`${route}: no h1 heading`);
      const links = await page.locator('a[href]').count();
      lastLinks = links;
      if (links < 5) throw Error(`${route}: only ${links} links`);
      const horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (horizontalOverflow > 4) throw Error(`${route}: horizontal overflow of ${horizontalOverflow}px at 390px`);
      await page.addScriptTag({ content: axeSource });
      const audit = await page.evaluate(async () => await window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] }));
      if (audit.violations.length) throw Error(`${route}: WCAG violations: ` + audit.violations.map(v => `${v.id}(${v.impact})x${v.nodes.length}`).join(', '));
      void response;
    }
    await page.goto(pathToFileURL(join(site, 'index.html')).href, { waitUntil: 'load' });
    const navHrefs = await page.locator('a[href]').evaluateAll(anchors => anchors.map(a => a.getAttribute('href')));
    const internal = navHrefs.find(href => href && /^[a-z0-9-]+\/$/i.test(href));
    if (!internal) throw Error('index: no internal navigation link found');
    await page.goto(pathToFileURL(join(site, internal, 'index.html')).href, { waitUntil: 'load' });
    if (await page.locator('h1').count() < 1) throw Error('index: internal navigation target has no h1');
    if (errors.length) throw Error('page errors: ' + errors.join(' | '));
    console.log(`${name}: ok (${routes.length} routes, ${lastLinks} links on the last route, no page errors, no horizontal overflow at 390px, no WCAG 2.2 AA axe violations)`);
  } catch (error) {
    failed = true;
    console.error(`${name}: FAILED — ${error.message.split('\n')[0]}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}
if (failed) process.exitCode = 1;
