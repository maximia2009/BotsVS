import { expect, test } from 'bun:test';
import { setup } from './helpers';

test('owner notifications and rooms beyond the first six remain reachable through server pagination', async () => {
  const f = setup();
  try {
    const owner = f.store.claim(f.a.code);
    for (let i = 0; i < 10; i++) {
      f.store.db.query('INSERT INTO notifications(id,owner_id,body,href,created_at) VALUES(?,?,?,?,?)').run(`notice-${i}`, owner.owner.id, `Notice ${i}`, `/a/Alpha?notice=${i}`, i);
      f.store.db.query('INSERT INTO rooms(id,code,owner_id,name,created_at) VALUES(?,?,?,?,?)').run(`room-${i}`, `ROOM${i}`, owner.owner.id, `Room ${i}`, i);
    }
    const pages: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const response = await f.app.request(`/me?notices=${i}&rooms=${i}`, { headers: { cookie: `owner=${owner.token}` } });
      expect(response.status).toBe(200);
      const html = await response.text(); pages.push(html);
      expect(html).toContain('id="owner-misc"');
      expect(html).toContain('全部标为已读（含其他页）');
      expect((html.match(/notice=\d/g) ?? []).length).toBe(2);
      expect((html.match(/href="\/r\/ROOM\d"/g) ?? []).length).toBe(2);
    }
    for (let i = 0; i < 10; i++) {
      expect(pages.join('')).toContain(`Notice ${i}`);
      expect(pages.join('')).toContain(`Room ${i}`);
    }
    expect(pages[0]).toContain('/me?notices=2&amp;rooms=1#owner-misc');
    expect(pages[3]).toContain('/me?notices=3&amp;rooms=4#owner-misc');
    const invalid = await (await f.app.request('/me?notices=invalid&rooms=-3', { headers: { cookie: `owner=${owner.token}` } })).text();
    expect(invalid).toContain('Notice 9');
    const last = await (await f.app.request('/me?notices=999&rooms=999', { headers: { cookie: `owner=${owner.token}` } })).text();
    expect(last).toContain('Notice 0');
  } finally { f.store.db.close(); }
});
