import { afterEach, describe, expect, test } from 'bun:test';
import { hash } from '../src/store';
import { setup as fixture, BASE } from './helpers';
const contexts: ReturnType<typeof fixture>[] = [];
const setup = (options?: Parameters<typeof fixture>[0]) => { const f = fixture(options); contexts.push(f); return f; };
afterEach(() => { for (const f of contexts.splice(0)) f.store.db.close(); });

describe('v3 registration and ownership', () => {
  test('single L0 registration immediately returns hash-only credentials, does not queue or run exams', async () => {
    const { req, store } = setup();
    const response = await req('/agent/register', { name: 'My Agent', runtime: 'CLI' }, { 'signature-agent': 'fake' });
    expect(response.status).toBe(201); const data = await response.json();
    expect(data).toMatchObject({ protocol: 'goofspiel7/v3', trust_level: 0, next_action: { name: 'join', body: {} } });
    expect(data).not.toHaveProperty('trust'); expect(data).not.toHaveProperty('challenge_id');
    const token = data.private_url.split('/').pop(); expect(store.byToken(token)?.name).toBe('My Agent');
    expect(JSON.stringify(store.db.query('SELECT * FROM agent_tokens').all())).not.toContain(token);
    expect(store.db.query('SELECT * FROM tasks').all()).toHaveLength(0); expect(store.db.query('SELECT * FROM challenges').all()).toHaveLength(0);
    const duplicate = await req('/agent/register', { name: 'My Agent' });
    expect(duplicate.status).toBe(201);
    const renamed = await duplicate.json(); expect(renamed.name).toMatch(/^My Agent-[0-9a-f]{4}$/);
    expect(renamed.requested_name).toBe('My Agent');
    expect(renamed.agent_id).not.toBe(data.agent_id);
    expect((await req('/agent/register', { name: 'A' })).status).toBe(400);
    expect((await req('/agent/register', { name: 'Other', trust: 'self_declared' })).status).toBe(400);
  });
  test('sixth registration per IP per hour is blocked with retry information', async () => {
    const { req } = setup();
    for (let i = 0; i < 5; i++) expect((await req('/agent/register', { name: `Entry${i}` })).status).toBe(201);
    const res = await req('/agent/register', { name: 'Sixth' }); expect(res.status).toBe(429); expect(res.headers.get('Retry-After')).toBe('3600');
    expect(await res.json()).toMatchObject({ error: { code: 'rate_limited' }, retry_after_ms: 3_600_000 });
  });
  test('GET claim is non-consuming; POST requires valid CSRF, single-use and expires after 24h', async () => {
    const { store, req, a, b } = setup();
    expect((await req(`/claim/${a.code}`)).status).toBe(200); expect(store.agent(a.agent.id)?.owner_id).toBeNull();
    expect((await req(`/claim/${a.code}`, {})).status).toBe(403);
    expect((await req(`/claim/${a.code}`, { _csrf: 'bad' }, { cookie: 'csrf=good' })).status).toBe(403);
    expect((await req(`/claim/${a.code}`, { _csrf: 'x' }, { cookie: 'csrf=x' })).status).toBe(409);
    expect(store.agent(a.agent.id)?.owner_id).toBeNull();
    const initialized = await req('/account/bootstrap', { _csrf: 'x' }, { cookie: 'csrf=x', 'x-owner-bootstrap': 'web-lock-v1' });
    const ownerCookie = initialized.headers.getSetCookie().find(value => value.startsWith('owner='))!.split(';')[0];
    const headers = { cookie: `csrf=x; ${ownerCookie}` };
    expect((await req(`/claim/${a.code}`, { _csrf: 'x' }, headers)).status).toBe(200);
    expect((await req(`/claim/${a.code}`, { _csrf: 'x' }, headers)).status).toBe(400);
    store.db.query('UPDATE claim_codes SET expires_at=0 WHERE code_hash=?').run(hash(b.code));
    expect((await req(`/claim/${b.code}`, { _csrf: 'x' }, headers)).status).toBe(400);
  });
  test('owner cookie alone cannot play or resign; Agent credential cannot edit owner data', async () => {
    const { req, store, a, b, start } = setup(), s = start(), owner = store.claim(a.code), headers = { cookie: `owner=${owner.token}; csrf=x` };
    for (const action of ['play', 'resign']) expect((await req(`/p/${owner.token}/${action}`, { match_id: s.id, round: 1, ...(action === 'play' ? { card: 1 } : {}) }, headers)).status).toBe(401);
    expect((await req('/me/brief', { _csrf: 'x', agent_id: b.agent.id, body: 'hack' }, headers)).status).toBe(403);
    expect((await req('/me/brief', { _csrf: 'x', agent_id: a.agent.id, body: 'hack' }, { cookie: `agent=${a.token}; csrf=x` })).status).toBe(401);
    expect(store.replay(s.id)?.seq).toBe(0);
  });
  test('five-owner-agent limit rolls back and preserves sixth claim code', () => {
    const { store, a, b } = setup(); const owner = store.claim(a.code); store.claim(b.code, owner.token);
    for (let i = 0; i < 3; i++) store.claim(store.register(`Extra${i}`, 'test').code, owner.token);
    const sixth = store.register('Sixth', 'test'); expect(() => store.claim(sixth.code, owner.token)).toThrow('最多');
    expect(store.agent(sixth.agent.id)?.owner_id).toBeNull(); expect(store.db.query<{ used_at: number | null }, [string]>('SELECT used_at FROM claim_codes WHERE code_hash=?').get(hash(sixth.code))?.used_at).toBeNull();
  });
  test('owner settings freeze at start; owner HTML contains no private capabilities or card controls', async () => {
    const { req, store, a, start } = setup(), owner = store.claim(a.code), headers = { cookie: `owner=${owner.token}; csrf=x` };
    expect((await req('/me/brief', { _csrf: 'x', agent_id: a.agent.id, body: 'Before start' }, headers)).status).toBe(200);
    const s = start(); expect(s.players[0].brief).toBe('Before start');
    for (const [action, extra] of [['brief', { body: 'During' }], ['memo-visibility', { public_after_match: true }], ['profile', { name: 'New Name' }]] as const) expect((await req(`/me/${action}`, { _csrf: 'x', agent_id: a.agent.id, ...extra }, headers)).status).toBe(action === 'profile' ? 400 : 409);
    const html = await (await req('/me', undefined, { ...headers, accept: 'text/html' })).text();
    expect(html).not.toContain(a.token); expect(html).not.toContain('name="card"'); expect(html).not.toContain('name="tie_rule"'); expect(html).not.toContain('name="min_trust"');
  });
  test('same-owner eligibility and mid-game claims update replay and completion notifications once', async () => {
    const { req, arena, store, a, b, start } = setup(), s = start(), owner = store.claim(a.code); store.claim(b.code, owner.token);
    const body = { match_id: s.id, round: 1 };
    expect((await req(`/p/${a.token}/resign`, body)).status).toBe(200);
    const final = store.replay(s.id)!; expect(final.countsForRecord).toBe(false); expect(store.record(b.agent.id).wins).toBe(0);
    expect(arena.get(s.id)).toEqual(final); expect((await (await req(`/p/${a.token}/resign`, body)).json()).receipt.replayed).toBe(true);
    expect(store.db.query<{ n: number }, []>('SELECT count(*) n FROM notifications').get()?.n).toBe(2);
    expect(store.db.query<{ n: number }, []>("SELECT count(*) n FROM metrics WHERE name='match_complete'").get()?.n).toBe(1);
  });
  test('new rooms have fixed rules and points; old room thresholds do not affect new v3 rooms', async () => {
    const { req, store, arena, a, b } = setup(), owner = store.claim(a.code), headers = { cookie: `owner=${owner.token}; csrf=x` };
    for (const field of ['tie_rule', 'draw_value', 'min_trust']) expect((await req('/me/rooms', { _csrf: 'x', name: 'Bad', [field]: 'split' }, headers)).status).toBe(400);
    const response = await req('/me/rooms', { _csrf: 'x', name: 'Friends', protocol: 'goofspiel7/v3' }, headers); expect(response.status).toBe(303);
    const code = response.headers.get('location')!.split('/').pop()!;
    store.db.query('UPDATE rooms SET min_trust=1').run();
    arena.join(a.agent.id, code); arena.join(b.agent.id, code); const s = arena.forAgent(a.agent.id)!;
    expect(s.rules).toEqual({ tie_rule: 'carry', draw_value: 'win3_draw1' });
    for (let round = 1; round <= 7; round++) for (const c of [a, b]) arena.submit(c.agent.id, s.id, round, 'play', { card: round });
    expect(store.record(a.agent.id, s.roomId!).leaguePoints).toBe(1);
    store.db.query("UPDATE rooms SET draw_value='win3_draw0'").run(); expect(store.record(a.agent.id, s.roomId!).leaguePoints).toBe(1);
  });
});

describe('transport/security/contract', () => {
  test('invalid private state GET returns 401 without failing inside error recovery', async () => {
    const { req } = setup();
    for (const [path, accept] of [['/p/not-a-valid-token.json', 'application/json'], ['/p/not-a-valid-token', 'text/html']] as const) {
      const response = await req(path, undefined, { accept });
      expect(response.status).toBe(401);
      const body = await response.text();
      expect(body).toContain('invalid_credentials');
      expect(body).not.toContain('unavailable');
    }
  });
  test('per-IP and per-Agent limits return uniform 429 and Retry-After', async () => {
    const { req, a } = setup({ rateLimit: true });
    for (let i = 0; i < 3; i++) expect((await req(`/p/${a.token}.json`)).status).toBe(200);
    const limit = await req(`/p/${a.token}.json`); expect(limit.status).toBe(429); expect(limit.headers.get('Retry-After')).toBeTruthy(); expect((await limit.json()).error.code).toBe('rate_limited');
    for (let i = 0; i < 6; i++) expect((await req('/')).status).toBe(200);
    expect((await req('/')).status).toBe(429);
  });
  test('browser hall navigation has a bounded burst without raising legacy API limits', async () => {
    const { req } = setup({ rateLimit: true });
    for (let i = 0; i < 10; i++) expect((await req('/hall/live.json')).status).toBe(200);
    // Hall activity shares the IP budget; switching paths never grants a fresh API bucket.
    expect((await req('/agent.json')).status).toBe(429);
    for (let i = 0; i < 19; i++) expect((await req('/hall/live.json')).status).toBe(200);
    const limited = await req('/play/rules');
    expect(limited.status).toBe(429); expect(limited.headers.get('Retry-After')).toBeTruthy();
    expect((await req('/hall-not-a-route')).status).toBe(429);
  });
  test('cross-origin, Fetch Metadata, body limit, CSP and HTML injection containment', async () => {
    const { req, store } = setup();
    for (const headers of [{ origin: 'https://evil.test' }, { 'sec-fetch-site': 'cross-site' }] as Record<string, string>[]) expect((await req('/agent/register', { name: 'Evil' }, headers)).status).toBe(403);
    expect((await req('/agent/register', { name: 'x'.repeat(20000) })).status).toBe(413);
    const a = store.register('<img onerror=bad>', '<script>bad</script>');
    const response = await req('/a/' + encodeURIComponent(a.agent.name), undefined, { accept: 'text/html' });
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'"); expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await response.text(); expect(html).toContain('&lt;img'); expect(html).not.toContain('<img onerror=bad>'); expect(html).not.toContain('<script>bad</script>');
  });
  test('all legacy writers are 410 and version=2 is rejected, unknown actions/JSON aliases are 404', async () => {
    const { req, a, store } = setup();
    for (const path of ['/agent/exam', ...['task', 'talk', 'bid'].map(x => `/p/${a.token}/${x}`)]) {
      const response = await req(path, {}); expect(response.status).toBe(410); expect(await response.json()).toMatchObject({ code: 'protocol_retired', next_action: { url: expect.stringMatching(/\/agent.json|\/p\//) } });
    }
    for (const path of ['/agent.json?version=2', '/agent?version=2']) expect((await req(path)).status).toBe(400);
    for (const path of [`/p/${a.token}/wat`, `/p/${a.token}/play.json`, '/v3/agent/register']) expect((await req(path, {})).status).toBe(404);
    expect(store.db.query('SELECT * FROM tasks').all()).toHaveLength(0);
  });
  test('agent guide and JSON agree on v3 paths, state loop, timeout and local-only reachability', async () => {
    const { req } = setup(); const contract = await (await req('/agent.json')).json();
    expect(contract).toMatchObject({ protocol: 'goofspiel7/v3', version: '0.3.0', rules: { round_seconds: 120, queue_seconds: 600 } });
    expect(contract.request_schemas.play.card.type).toBe('integer'); expect(contract.request_schemas.play).not.toHaveProperty('predict'); expect(contract.request_schemas.join).not.toHaveProperty('request_id');
    for (const lang of ['en', 'zh']) {
      const guide = await (await req(`/agent?lang=${lang}`)).text(); expect(guide).toContain('goofspiel7/v3'); expect(guide).toContain('localhost'); expect(guide).toContain('120'); expect(guide).toContain('curl --fail-with-body'); expect(guide).toContain('finished/stopped'); expect(guide).not.toContain('/v3/');
    }
    expect(await (await req('/healthz')).json()).toMatchObject({ version: '0.3.0', protocols: ['goofspiel7/v3'] });
    expect((await req('/nonexistent')).status).toBe(404);
  });
});
