import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Hall } from '../src/hall';
import { hallPage, liveTablePage } from '../src/hall-views';
import { viewTabs, watch, report, board, timeline } from '../src/views';
import { setup } from './helpers';

const css = readFileSync(new URL('../public/arena.css', import.meta.url), 'utf8');

test('view tabs are native radios with labels, one checked, no inline style or script', () => {
  const html = viewTabs('x', ['甲', '乙', '丙']);
  expect(html.match(/type="radio"/g)).toHaveLength(3);
  expect(html.match(/ checked/g)).toHaveLength(1);
  expect(html).toContain('<label class="view-tab" for="view-x-2">乙</label>');
  expect(html).not.toMatch(/\sstyle\s*=|<script/i);
});

test('every pane value a page can emit has a CSS rule (wide and narrow)', () => {
  for (let i = 1; i <= 8; i++) {
    expect(css).toContain(`.tabbed:has(> .view-tabs-always .view-tab-input[value="${i}"]:checked) [data-pane]:not([data-pane~="${i}"])`);
    expect(css).toContain(`.tabbed:has(> .view-tabs .view-tab-input[value="${i}"]:checked) [data-pane]:not([data-pane~="${i}"])`);
  }
});

test('hall, table, watch and report render inside one screen frame with panes', () => {
  const f = setup();
  try {
    const hall = new Hall(f.arena);
    const hallHtml = hallPage(hall, null, 'csrf');
    expect(hallHtml).toContain('class="screen hall-screen tabbed"');
    for (const pane of ['1', '2', '3']) expect(hallHtml).toContain(`data-pane="${pane}"`);
    const s = f.start();
    for (const html of [watch(s), liveTablePage(s, 1, 'sse')]) {
      expect(html).toContain('class="screen match-screen tabbed"');
      expect(html).toContain('id="scoreboard" data-pane="1"');
      expect(html).toContain('id="round-history" data-pane="2"');
    }
    expect(report(s, 'http://x')).toContain('class="screen report-screen tabbed"');
    // Live fragments keep pane markers so a refresh does not reveal hidden panes.
    expect(board(s) + timeline(s)).toContain('data-pane="2"');
  } finally { f.store.db.close(); }
});

test('round details and replay open as closable sheets instead of extending the page', () => {
  const f = setup();
  try {
    let s = f.start();
    f.arena.submit(s.players[0].id, s.id, 1, 'play', { card: 3, talk: 'a', memo: 'm' });
    f.arena.submit(s.players[1].id, s.id, 1, 'play', { card: 5, talk: 'b', memo: 'm' });
    s = f.arena.get(s.id)!;
    const html = timeline(s);
    expect(html).toContain('<details class="sheet" name="round-detail" id="round-detail-1">');
    expect(html).toContain('data-close-details');
    expect(liveTablePage(s, 1, 'sse')).toContain('<details class="table-replay sheet">');
    const js = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
    expect(js).toContain("event.key === 'Escape'");
  } finally { f.store.db.close(); }
});
