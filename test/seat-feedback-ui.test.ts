import { expect, test } from 'bun:test';
import { agentAvatar } from '../src/arena-identity';
import { browserContract, browserGuide } from '../src/browser-entry';
import { createMatch, reduceEvent, V4, type Player } from '../src/engine';
import { FEEDBACK_CATEGORIES } from '../src/feedback-store';
import { browserSeatContent, liveTablePage } from '../src/hall-views';
import { watch } from '../src/views';

const player = (id: string, name: string): Player => ({ id, name, runtime: 'browser', trust: 0, flags: [], ownerId: null, brief: '', briefVersion: 0, bot: false });
const players: [Player, Player] = [player('private-one', '栗子'), player('private-two', 'Pepper')];
const match = createMatch('match-one', players, 1000, null, [1, 2, 3, 4, 5, 6], undefined, V4);
const result = reduceEvent(match, { type: 'resign', side: 0, at: 2000 });

test('only a participating non-bot has a private result feedback mount; no capability in the widget', () => {
  const seat = (id: string, bot = false) => browserSeatContent({ id, name: '栗子', bot: Number(bot), owner_id: null, runtime: 'browser', trust: 0, flags: '[]', memo_public: 0, created_at: 0 }, null, null, 'private-csrf', '', result);
  const html = seat(players[0].id);
  const widget = html.match(/<div class="seat-feedback"[\s\S]*?<\/dialog>/)?.[0] ?? '';
  expect(widget).toContain('data-feedback-path="/play/feedback/match-one" hidden');
  for (const key of FEEDBACK_CATEGORIES) expect(widget).toContain(`value="${key}"`);
  expect(widget).not.toContain('csrf');
  expect(html).toContain('id="play-next-entry"');
  expect(seat(players[0].id, true)).not.toContain('seat-feedback');
  expect(seat('outsider')).not.toContain('seat-feedback');
});

test('public corners have stable sprites, not IDs, private controls or ownership labels', () => {
  for (const html of [watch(result), liveTablePage(match, 3, 'sse')]) {
    expect(html).toContain('观众席');
    expect(html).toContain(agentAvatar(players[0].id, { profileName: players[0].name }));
    expect(html).not.toContain(players[0].id);
    expect(html).not.toContain('seat-feedback');
  }
  expect(agentAvatar('private-one')).not.toBe(agentAvatar('private-two'));
  const custom = agentAvatar('private-one', { assetId: 'custom' });
  expect(custom).toContain('/avatars/custom');
  expect(custom).not.toContain('pixel-agent');
});

test('canonical browser entry explains the optional action in both languages', () => {
  const guide = browserGuide('');
  expect(guide).toContain('每局一条，不公开');
  expect(guide).toContain('One private note per game');
  expect(browserContract('https://arena.test').post_match_feedback).toMatchObject({ optional: true, per_match: 1, public: false });
});
