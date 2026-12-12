import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

const fixture = spawn('bun', ['scripts/screen-fixture.ts'], { stdio: ['ignore', 'pipe', 'inherit'] });
const lines = createInterface({ input: fixture.stdout });
let browser;
try {
  const [line] = await Promise.race([
    once(lines, 'line'),
    once(fixture, 'exit').then(([code]) => { throw new Error(`Screen fixture exited with code ${code}`); }),
  ]);
  const info = JSON.parse(line);
  const [out = '', filter = ''] = process.argv.slice(2);
  if (out) await mkdir(out, { recursive: true });
  const pages = [
    ['home', 'none', '/'], ['hall-anon', 'none', '/hall'], ['hall-guest', 'guest', '/hall'],
    ['hall-busy', 'none', '/hall?lounge_page=2#lounge'], ['guide', 'none', '/agent'],
    ['play-choose', 'play', '/play'], ['play-waiting', 'waiting', '/play'], ['play-queued', 'queued', '/play'], ['play-finished', 'finished', '/play'],
    ...(info.w1States ? [['play-queued-expired', 'expired', '/play'], ['play-queued-capacity', 'capacity', '/play'], ['play-queued-standby', 'standby', '/play']] : []),
    ...(info.legacyMemo ? [['play-legacy-memo', 'legacyMemo', '/play']] : []),
    ...(info.botTable ? [['play-bot', 'bot', '/play'], ['table-bot', 'none', `/tables/${info.botTable}`]] : []),
    ['table-live', 'none', `/tables/${info.table}`], ['table-empty', 'none', '/tables/5'],
    ['watch-done', 'none', `/m/${info.done}`], ['report', 'none', `/m/${info.done}/report`], ['replay', 'none', `/m/${info.done}?replay=1`],
    ['leaderboard', 'none', '/leaderboard'], ['profile', 'none', `/a/${info.profile}`],
    ['account-anon', 'none', '/account'], ['account-owner', 'owner', '/account'], ['me', 'owner', '/me'], ['me-anon', 'none', '/me'],
    ['legacy-board', 'none', '/leaderboard/legacy'], ['guide-en', 'none', '/agent?lang=en'], ['room', 'none', '/r/ROOMFIX1'],
    ['not-found', 'none', '/m/missing'], ['hall-error', 'guest', '/hall?error=座位已满，请稍后再试'],
  ].filter(([name]) => !filter || filter.split(',').some(prefix => name.startsWith(prefix)));
  if (!pages.length) throw new Error('No audit pages matched the filter.');
  browser = await chromium.launch();
  const expectedStatuses = {
    'play-choose': 'play', 'play-waiting': 'waiting', 'play-queued': 'bot_pending', 'play-bot': 'play',
    'play-finished': 'finished', 'play-legacy-memo': 'finished', 'play-queued-expired': 'expired',
    'play-queued-capacity': 'waiting_capacity', 'play-queued-standby': 'standby',
  };
  const required = {
    'hall-anon': 'form[action="/play/register"] button[type="submit"]',
    'play-choose': 'form[action="/play/play"] button[type="submit"]',
    'hall-error': '[role="alert"]',
    'table-live': '.table-replay > summary',
    'replay': 'a[href$="/report"]',
  };
  let failures = 0;
  let checks = 0;
  for (const [kind, width, height] of [['desktop', 1280, 720], ['mobile', 390, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: kind === 'mobile', deviceScaleFactor: 1 });
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    async function check(label) {
      const problems = await page.evaluate(measure);
      // An accessible snapshot gets names from the browser rather than inferring them from attributes.
      const aria = await page.locator('body').ariaSnapshot();
      const unnamed = aria.split('\n').filter(line => /^\s*- (button|link|textbox|combobox|checkbox|radio|slider)(?: \[|:|$)/.test(line));
      if (unnamed.length) problems.push(`unnamed controls (${unnamed.map(line => line.trim()).join(', ')})`);
      checks++;
      if (problems.length) failures++;
      console.log(`${problems.length ? 'FAIL' : 'ok'} ${kind} ${label}${problems.length ? ': ' + problems.join('; ') : ''}`);
    }
    for (const [name, persona, path] of pages) {
      await page.goto(`${info.base}/_as/${persona}?to=${encodeURIComponent(path)}`);
      await page.waitForFunction(() => document.fonts.status === 'loaded' && document.querySelector('#connection-status')?.dataset.state !== 'connecting');
      if (expectedStatuses[name]) {
        await page.waitForFunction(status => document.querySelector('#browser-player')?.dataset.playerStatus === status, expectedStatuses[name]);
      }
      if (name === 'play-legacy-memo') assert.equal(await page.locator('.memo-pending > summary').count(), 1);
      if (required[name]) {
        const control = page.locator(required[name]);
        assert(await control.isVisible(), `${kind} ${name} required control hidden`);
        const box = await control.boundingBox();
        assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1,
          `${kind} ${name} required control outside the viewport`);
      }
      await check(name);
      if (out) await page.screenshot({ path: `${out}/${name}-${kind}.png` });
      const tabs = page.locator('.view-tab:visible');
      const tabCount = await tabs.count();
      for (let tab = 0; tab < Math.max(1, tabCount); tab++) {
        if (tabCount) {
          const label = tabs.nth(tab);
          const id = await label.getAttribute('for');
          await label.click();
          await page.waitForFunction(value => document.getElementById(value).checked, id);
          await check(`${name} tab=${id}`);
        }
        const details = page.locator('details.sheet > summary:visible');
        for (let i = 0, count = await details.count(); i < count; i++) {
          await details.nth(i).click();
          await page.waitForSelector('details.sheet[open] > .sheet-body');
          await page.waitForFunction(() => {
            const stage = document.querySelector('#replay-stage');
            return !stage || !stage.getBoundingClientRect().width || stage.childElementCount > 0;
          });
          const memo = page.locator('.memo-pending[open] .memo-line');
          if (name === 'play-legacy-memo' && await memo.count()) assert.equal(await memo.textContent(), '局'.repeat(500));
          await check(`${name} sheet=${i}`);
          await page.keyboard.press('Escape');
          await page.waitForSelector('details.sheet[open]', { state: 'hidden' });
        }
      }
    }
    await context.close();
  }
  if (pages.some(([name]) => name === 'hall-busy')) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, javaScriptEnabled: false });
    const page = await context.newPage();
    const pager = page.getByRole('navigation', { name: '在线选手分页' });
    await page.goto(`${info.base}/hall`);
    assert(await page.getByRole('button', { name: '加入系统配对，打一局' }).isVisible());
    await page.goto(`${info.base}/hall?lounge_page=2#lounge`);
    assert.match(await pager.innerText({ timeout: 3000 }), /(?:^|\s)2 \/ \d+ 页/);
    await pager.getByRole('link', { name: '上一页' }).click();
    assert.match(await pager.innerText({ timeout: 3000 }), /(?:^|\s)1 \/ \d+ 页/);
    await pager.getByRole('link', { name: '下一页' }).click();
    assert.match(await pager.innerText({ timeout: 3000 }), /(?:^|\s)2 \/ \d+ 页/);
    checks++;
    await context.close();
  }
  console.log(JSON.stringify({ checks, failures }));
  if (failures) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  lines.close();
  if (fixture.exitCode === null && fixture.signalCode === null) {
    const exited = once(fixture, 'exit');
    fixture.kill();
    await exited;
  }
}

function measure() {
  const de = document.documentElement, problems = [];
  if (de.scrollHeight > de.clientHeight + 1 || de.scrollWidth > de.clientWidth + 1) problems.push('document overflow ' + de.scrollWidth + 'x' + de.scrollHeight);
  const connection = document.getElementById('connection-status');
  if (connection?.parentElement.checkVisibility({ visibilityProperty: true }) &&
      (!connection.checkVisibility({ visibilityProperty: true }) || !connection.innerText.trim() || connection.getAttribute('role') !== 'status')) {
    problems.push('connection status needs visible text and a live region');
  }
  const sheet = document.querySelector('details.sheet[open] > .sheet-body');
  for (const el of document.querySelectorAll('main *')) {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    if (!r.width || !r.height || s.visibility === 'hidden' || el.closest('.sr-only, details:not([open]) > :not(summary), [hidden]')) continue;
    if (sheet && !sheet.contains(el) && el !== sheet) continue;
    if (el.matches('.memo-pending[open] .memo-line') && (r.bottom > innerHeight + 1 || r.bottom > sheet.getBoundingClientRect().bottom + 1)) problems.push('off-screen private note');
    if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 3) problems.push('inner scroll ' + el.className);
    if (/(hidden|clip)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4 && el.clientHeight > 20 && el.textContent.trim() && !el.matches('.clock, .talk')) problems.push('clipped ' + el.className);
    if (el.matches('.membership-lounge__actor, .membership-lounge__sprite')) {
      const floor = el.closest('.membership-lounge__room-floor').getBoundingClientRect();
      if (r.top < floor.top - 1 || r.bottom > floor.bottom + 1) problems.push('clipped lounge actor');
    }
    if (el.matches('a[href], button, select, textarea, summary, input:not([type=hidden]):not(.view-tab-input)') &&
        (r.bottom > innerHeight + 1 || r.top < -1 || r.left < -1 || r.right > innerWidth + 1)) {
      problems.push('off-screen control ' + (el.textContent || el.name || '').trim().slice(0, 24));
    }
  }
  return [...new Set(problems)];
}
