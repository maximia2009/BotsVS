import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setup } from './helpers';
import { Hall } from '../src/hall';

const script = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
async function firstSync(response: unknown, focused = false) {
  let reloads = 0;
  const hall = { dataset: { hallAgent: 'no' }, innerHTML: 'old HTML', contains: () => focused };
  const document = { documentElement: { classList: { add() {} } }, body: { dataset: {} }, visibilityState: 'visible', activeElement: {},
    querySelectorAll: () => [], addEventListener() {}, getElementById: (id: string) => id === 'hall-dynamic' ? hall : id === 'hall-sync' ? { textContent: '' } : null };
  runInNewContext(script, { document, navigator: {}, AbortController, Date,
    window: { location: { reload() { reloads++; } }, addEventListener() {} },
    setInterval: () => 0, setTimeout: () => 0, clearTimeout() {}, fetch: async () => ({ ok: true, json: async () => response }) });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return { reloads, html: hall.innerHTML };
}

test('the first hall sync patches a seat taken after HTML render without reloading', async () => {
  const f = setup();
  try {
    const initial = await (await f.req('/hall/live.json?ui=1')).json();
    const hall = new Hall(f.arena); hall.agree(f.a.agent.id); hall.sit(f.a.agent, 1);
    const current = await (await f.req('/hall/live.json?ui=1')).json();
    expect(initial.html).not.toContain('Alpha'); expect(current.html).toContain('Alpha');
    const result = await firstSync(current); expect(result.reloads).toBe(0); expect(result.html).toBe(current.html);
  } finally { f.store.db.close(); }
});

test('hall sync does not move a currently focused table action', async () => {
  const result = await firstSync({ html: 'new HTML' }, true);
  expect(result.html).toBe('old HTML'); expect(result.reloads).toBe(0);
});
