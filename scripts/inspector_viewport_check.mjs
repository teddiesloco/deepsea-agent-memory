// Manual Inspector check in a real browser (not part of npm test; requires Playwright installed locally):
// 18 testids in all 4 states, no horizontal scroll at 375/768/1280 px, focus is visible.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { createEngine } from '../src/engine.js';
import { createHttpHandler } from '../src/http_server.js';
import { TESTIDS } from '../web/inspector/app.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const engine = createEngine({ encryptionKey: randomBytes(32).toString('hex'), owners: ['owner'] });
engine.ensureScope('default');
engine.ingestSource({ scopeId: 'default', principalId: 'owner', sourceId: 'chat-1', content: 'Chị Lan chốt đơn 12 thùng, giao thứ Sáu. Giá 285.000đ/thùng. '.repeat(6) });
await engine.drainQueue({});
const server = createServer(createHttpHandler(engine, { tokens: { 'tok-owner': 'owner' }, ratePerMinute: 100 }));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/api/deepsea/inspector`;
const browser = await chromium.launch();
const report = [];
for (const width of [375, 768, 1280]) {
  await new Promise((r) => setTimeout(r, 1100)); // Inspector rate-limits to 5 req/s per IP
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await page.goto(url);
  const check = async (state) => {
    const missing = [];
    for (const id of TESTIDS) if (!(await page.$(`[data-testid="${id}"]`))) missing.push(id);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    report.push({ width, state, missing, overflow, shown: await page.textContent('[data-testid="prototype-state"]') });
  };
  await check('idle');
  await page.fill('#memory-token', 'tok-owner');
  await page.fill('[data-testid="memory-query"]', 'đơn hàng của chị Lan');
  await page.click('[data-testid="memory-recall"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="prototype-state"]').textContent === 'ready');
  await page.click('[data-testid="memory-results"] li button');
  await check('ready');
  await page.fill('[data-testid="memory-scope"]', 'không hợp lệ!');
  await page.click('[data-testid="memory-recall"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="prototype-state"]').textContent === 'error');
  await check('error');
  await page.keyboard.press('Tab');
  const focusVisible = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle !== 'none');
  report.push({ width, focusVisible });
  if (width === 375) await page.screenshot({ path: process.argv[2] || 'inspector-375.png', fullPage: true });
  await page.close();
}
await browser.close();
server.close();
engine.close();
console.log(JSON.stringify(report, null, 1));
const bad = report.filter((r) => r.missing?.length || r.overflow || r.focusVisible === false);
process.exitCode = bad.length ? 1 : 0;
