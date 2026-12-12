import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync('public/arena.js', 'utf8');
const enhancement = source.slice(source.indexOf('  const bootstrap ='), source.indexOf('  // Copy helpers:'));
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function tab(locks: unknown, fetch: (...args: any[]) => Promise<any>) {
  let submit!: (event: { preventDefault(): void }) => Promise<void>;
  const button = { disabled: false }, status = { textContent: '' };
  const form = { addEventListener: (_: string, fn: typeof submit) => { submit = fn; }, querySelector: () => button };
  let reloads = 0;
  runInNewContext(enhancement, {
    navigator: { locks }, fetch,
    document: { querySelector: (selector: string) => selector === '[data-owner-bootstrap]' ? form : selector === '[data-owner-bootstrap-status]' ? status : null },
    location: { reload: () => { reloads++; } }, URLSearchParams,
    FormData: class { *[Symbol.iterator]() { yield ['_csrf', 'initial']; } },
  });
  return { submit: () => submit({ preventDefault() {} }), button, status, reloads: () => reloads };
}

test('two tabs hold the same lock until bootstrap body/cookie installation and only initialize once', async () => {
  let tail = Promise.resolve();
  const names: string[] = [];
  const locks = { request(name: string, fn: () => Promise<void>) { names.push(name); const next = tail.then(fn); tail = next.catch(() => {}); return next; } };
  let initialized = false, posts = 0, rechecks = 0, finish!: () => void;
  const body = new Promise<void>(resolve => { finish = resolve; });
  const fetch = async (url: string, init?: RequestInit) => {
    if (url === '/account/session') { rechecks++; return { ok: true, json: async () => ({ initialized }) }; }
    expect(url).toBe('/account/bootstrap'); expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('x-owner-bootstrap')).toBe('web-lock-v1');
    posts++;
    return { ok: true, json: async () => { await body; initialized = true; return { initialized }; } };
  };
  const a = tab(locks, fetch), b = tab(locks, fetch);
  const first = a.submit(), second = b.submit();
  await flush();
  expect(posts).toBe(1); expect(rechecks).toBe(1); expect(a.reloads()).toBe(0); expect(b.reloads()).toBe(0);
  finish(); await Promise.all([first, second]);
  expect(names).toEqual(['ai-ufc-owner-session', 'ai-ufc-owner-session']);
  expect(posts).toBe(1); expect(rechecks).toBe(2); expect(a.reloads()).toBe(1); expect(b.reloads()).toBe(1);
});

test('unsupported Web Locks fails closed and never attempts a bootstrap', async () => {
  let calls = 0;
  const browser = tab(undefined, async () => { calls++; throw new Error('must not fetch'); });
  await browser.submit();
  expect(calls).toBe(0); expect(browser.reloads()).toBe(0);
  expect(browser.status.textContent).toContain('不支持 Web Locks');
});

test('a failed session check does not bootstrap and allows explicit retry', async () => {
  let calls = 0;
  const browser = tab({ request: (_: string, fn: () => Promise<void>) => fn() }, async () => { calls++; return { ok: false }; });
  await browser.submit();
  expect(calls).toBe(1); expect(browser.button.disabled).toBe(false); expect(browser.reloads()).toBe(0);
  expect(browser.status.textContent).toContain('初始化失败');
});
