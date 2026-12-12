import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

/** Drive the real submit/poll fragment handler against HTML from either SQLite runtime. */
export async function assertCancelFocus(waitingHtml: string, cancel: (path: string, body: URLSearchParams) => Promise<string>) {
  const script = readFileSync(new URL('../public/arena.js', import.meta.url), 'utf8');
  const source = script.slice(script.indexOf('  // A refreshed fragment'), script.indexOf('  const replay ='));
  const value = (html: string, attr: string) => html.match(new RegExp(`${attr}="([^" ]+)"`))?.[1];
  const state = (html: string) => ({ playerStatus: value(html, 'data-player-status'), playerIntent: value(html, 'data-player-intent'),
    playerTransport: 'poll', playerRevision: value(html, 'data-player-revision'), editKey: value(html, 'data-edit-key') });
  const waiting = state(waitingHtml);
  assert.equal(waiting.playerStatus, 'standby');
  assert.match(waitingHtml, /<form[^>]+action="\/play\/leave"[^>]*>/);
  assert.match(waitingHtml, /<button id="cancel-wait"/);
  assert(waiting.playerIntent);
  const csrf = value(waitingHtml, 'data-presence-csrf'); assert(csrf);
  // Submit to the real server once; then exercise distinct client deliveries of
  // the actual resulting fragment (including a committed but lost response).
  const terminalHtml = await cancel('/play/leave', new URLSearchParams({ _csrf: csrf, intent_id: waiting.playerIntent }));
  assert.equal(state(terminalHtml).playerStatus, 'cancelled');
  for (const delivery of ['response', 'poll']) for (const move of ['none', 'inside', 'outside', 'blur']) {
    const listeners = new Map<string, (event: { target: object }) => void>();
    const timers = new Map<number, { callback: () => unknown; ms: number }>();
    let serial = 0, posted = false;
    const body = {}, outside = {};
    const cancelButton = { id: 'cancel-wait', set disabled(disabled: boolean) {
      if (disabled && document.activeElement === cancelButton) document.activeElement = body;
    } };
    const guide = { id: '', matches: (selector: string) => selector === 'a[href]', getAttribute: () => '/agent#rules' };
    const document = { body, activeElement: cancelButton as object, visibilityState: 'visible', querySelectorAll: () => [],
      getElementById: (id: string) => id === 'browser-player' ? player : null,
      addEventListener: (name: string, fn: (event: { target: object }) => void) => listeners.set(name, fn) };
    const next = { focus: () => { document.activeElement = next; } };
    const restoredGuide = { focus: () => { document.activeElement = restoredGuide; } };
    const heading = { tabIndex: 0, focus: () => { document.activeElement = heading; } };
    let html = waitingHtml, submit: (event: object) => Promise<void> = async () => assert.fail('missing submit handler');
    const player = { dataset: { ...waiting }, contains: (el: object) => el === cancelButton || el === guide,
      addEventListener: (name: string, listener: typeof submit) => { assert.equal(name, 'submit'); submit = listener; },
      querySelectorAll: () => [], querySelector: (selector: string) => {
        if (selector === '#play-next-entry' && /<a id="play-next-entry"[^>]+href="\/hall#join"/.test(html)) return next;
        if (selector === 'a[href="/agent#rules"]' && html.includes('href="/agent#rules"')) return restoredGuide;
        if (selector === 'h1, h2, legend') return heading;
        return null;
      },
      get innerHTML() { return html; }, set innerHTML(value: string) {
        html = value;
        if (this.contains(document.activeElement)) document.activeElement = body;
      },
    };
    class Form {
      action = 'https://fixture.test/play/leave';
      querySelectorAll() { return [cancelButton]; }
      contains(node: object) { return node === cancelButton; }
    }
    runInNewContext(source, { document, window: { addEventListener() {} }, AbortController, URL, URLSearchParams, HTMLFormElement: Form,
      CSS: { escape: (text: string) => text }, setTimeout: (callback: () => unknown, ms: number) => { timers.set(++serial, { callback, ms }); return serial; },
      clearTimeout: (id: number) => timers.delete(id), updateClock() {},
      waitingPlayer: (state: string) => state === 'standby', terminalPlayer: (state: string) => state === 'cancelled',
      FormData: class { *[Symbol.iterator]() { yield ['_csrf', csrf]; yield ['intent_id', waiting.playerIntent]; } },
      DOMParser: class { parseFromString(html: string) { return { getElementById: () => ({ innerHTML: html, dataset: state(html) }) }; } },
      fetch: async (url: string) => {
        if (url.startsWith('/play/status')) return Response.json(posted
          ? { status: 'cancelled', revision: state(terminalHtml).playerRevision, html: terminalHtml }
          : { status: 'standby', revision: waiting.playerRevision });
        posted = true; assert.equal(document.activeElement, body); // Browsers blur disabled controls.
        if (move !== 'none') {
          document.activeElement = move === 'outside' ? outside : guide;
          listeners.get('focusin')!({ target: document.activeElement });
          if (move === 'blur') document.activeElement = body;
        }
        if (delivery === 'poll') throw new Error('response lost after commit');
        return { ok: true, url: 'https://fixture.test/play', text: async () => terminalHtml };
      },
      monoNow: () => 0,
    });
    const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    await flush();
    await submit({ target: new Form(), submitter: cancelButton, preventDefault() {} });
    if (delivery === 'poll') { const poll = [...timers.values()].find(timer => timer.ms === 50); assert(poll); await poll.callback(); }
    assert(posted);
    assert.equal(player.dataset.playerStatus, 'cancelled');
    assert.equal(document.activeElement, ({ none: next, inside: restoredGuide, outside, blur: body })[move], `${delivery}: ${move}`);
  }
}
