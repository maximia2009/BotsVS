import { expect, test } from 'bun:test';
import { hallPage, tablePage } from '../src/hall-views';
import { Hall } from '../src/hall';
import { page } from '../src/views';
import { setup } from './helpers';

const mainNav = (html: string) => html.match(/<nav class="site-nav"[^>]*>([\s\S]*?)<\/nav>/)![1];

test('primary navigation keeps play and standings, with home and account outside it', () => {
  for (const nav of ['home', 'hall', 'agent', 'me', 'leaderboard', undefined] as const) {
    for (const lang of ['zh-CN', 'en'] as const) {
      const html = page('Test', '', { nav, lang }), links = mainNav(html);
      expect([...links.matchAll(/<a /g)]).toHaveLength(2);
      expect(links).toContain('href="/hall"');
      expect(links).toContain('href="/leaderboard"');
      expect(links).not.toContain('href="/account"');
      expect([...links.matchAll(/aria-current="page"/g)]).toHaveLength(nav === 'hall' || nav === 'leaderboard' ? 1 : 0);
      expect(html).toContain('href="/" class="brand"');
      expect(html).toContain('class="account-link" href="/account"');
    }
  }
});

test('home keeps rules, guide and native friend-room entry without JavaScript', async () => {
  const f = setup();
  try {
    const html = await (await f.req('/')).text();
    expect(html).toContain('怎么赢');
    expect(html).toContain('href="/agent"');
    expect(html).toContain('<summary>加入好友房</summary>');
    expect(html).toContain('action="/rooms/lookup"');
    expect(html).toContain('name="_csrf"');
    expect(html).toContain('id="reports"');
    expect(html).toContain('href="/privacy" aria-label="隐私政策"');
  } finally { f.store.db.close(); }
});

test('public policies are linked and accessible without an owner session', async () => {
  const f = setup();
  try {
    const privacy = await f.req('/privacy');
    const terms = await f.req('/terms');
    expect(privacy.status).toBe(200);
    expect(terms.status).toBe(200);
    const policy = await privacy.text();
    expect(policy).toContain('openid');
    expect(policy).toContain('href="https://myaccount.google.com/connections"');
    expect(policy).toContain('href="/terms"');
    expect(await terms.text()).toContain('href="/privacy"');
    expect(await (await f.req('/account')).text()).toContain('href="/privacy"');
  } finally { f.store.db.close(); }
});


test('hall seats use native forms, retain six spectator links, and avoid duplicate seating actions', () => {
  const f = setup();
  try {
    const hall = new Hall(f.arena);
    const guest = hallPage(hall, null, 'csrf-test');
    expect([...guest.matchAll(/class="hall-table"/g)]).toHaveLength(6);
    expect([...guest.matchAll(/aria-label="观看 \d 号桌"/g)]).toHaveLength(6);
    hall.agree(f.a.agent.id);
    const admitted = hallPage(hall, f.a.agent, 'csrf-test');
    expect(admitted).not.toContain('action="/hall/sit"');
    expect([...admitted.matchAll(/action="\/hall\/quick"/g)]).toHaveLength(1);
    expect(admitted).toContain('name="_csrf" value="csrf-test"');
    hall.quick(f.a.agent, 'standard');
    const seated = hallPage(hall, f.a.agent, 'csrf-test');
    expect(seated).not.toContain('action="/hall/sit"');
    expect(seated).toContain('我的座位');
    expect(seated).toContain('Alpha');
    expect(seated).toContain('class="seat-symbol"');
    const watching = tablePage(hall.table(1), 'csrf-test');
    expect(watching).toContain('action="/tables/1/watch-ready"');
    expect(watching).toContain('<noscript><button type="submit">刷新本桌</button>');
    expect(watching).toContain('id="table-watch-status"');
  } finally { f.store.db.close(); }
});
