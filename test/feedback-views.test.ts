import { describe, expect, test } from 'bun:test';
import { createMatch, reduceEvent, V4, type Match, type Player } from '../src/engine';
import { board, home, playerTurnStatus, report } from '../src/views';
import type { Arena } from '../src/store-core';

const player = (id: string, name: string): Player => ({
  id, name, runtime: 'test', trust: 0, flags: [], ownerId: `owner-${id}`,
  brief: 'public after finish', briefVersion: 1, bot: false, publishMemo: false,
});
function completedV4(): Match {
  let match = createMatch('feedback-match', [player('private-a', 'Alpha'), player('private-b', 'Bravo')], 1000, null, [1, 2, 3, 4, 5, 6], undefined, V4);
  for (let round = 1; round <= 6; round++) {
    match = reduceEvent(match, { type: 'play', side: 0, round, card: round, talk: 'I bid 7', memo: 'secret memo alpha', at: match.deadline - 2 });
    match = reduceEvent(match, { type: 'play', side: 1, round, card: 7 - round, talk: 'I bid 1', memo: 'secret memo bravo', at: match.deadline - 1 });
  }
  return match;
}

describe('bounded feedback views', () => {
  test('v4 board and report use six rounds, accessible score data and privacy allowlist', () => {
    const match = completedV4();
    const html = report(match, 'https://arena.example');
    expect(match.phase).toBe('finished');
    expect(board(match)).toContain('/ 6 轮');
    expect(html).toContain('比分走势');
    expect(html).toContain('<svg');
    expect(html).toContain('<div class="sr-only"><table class="score-chart-data">');
    expect(html).toContain('低牌争大池');
    expect(html).toContain('不表示喊话导致获胜');
    expect(html).toContain('未使用的手牌');
    expect(html).toContain('data-replay-index');
    expect(html).not.toContain('secret memo alpha');
    expect(html).not.toContain('secret memo bravo');
    expect(html).not.toContain('private-a');
    expect(html).not.toContain('owner-private-a');
  });

  test('turn feedback states opponent seal and uses precise server sample', () => {
    const serverNow = 1_900_000_000_000;
    const html = playerTurnStatus({
      status: 'play', deadline_at: new Date(serverNow + 60_000).toISOString(),
      seconds_left: 60, server_now: serverNow, submitted: { me: false, opp: true },
    });
    expect(html).toContain('对手已封存 ✓');
    expect(html).toContain(`data-now="${serverNow}"`);
    expect(html).toContain('aria-live="polite"');
  });

  test('empty home never features a zero-round resignation over a replayable normal game', () => {
    const match = completedV4();
    let empty = createMatch('empty-resignation', match.players, 1000, null, [1, 2, 3, 4, 5, 6], undefined, V4);
    empty = reduceEvent(empty, { type: 'resign', side: 0, at: 1001 });
    const arena = { store: { recent: () => [{ id: empty.id }, { id: match.id }] }, get: (id: string) => id === match.id ? match : empty, active: new Map() } as unknown as Arena;
    const html = home(arena, 'csrf');
    expect(html).toContain(`data-replay="${match.id}"`);
    expect(html).not.toContain(`data-replay="${empty.id}"`);
    expect(home({ ...arena, store: { recent: () => [{ id: empty.id }] } } as unknown as Arena, 'csrf')).not.toContain('data-replay=');
  });

  test('idle home labels a real replay and excludes scripted matches', () => {
    const match = completedV4();
    const arena = { store: { recent: () => [{ id: match.id }] }, get: () => match, active: new Map() } as unknown as Arena;
    const html = home(arena, 'csrf');
    expect(html).toContain('好局重播');
    expect(html).toContain(`data-replay="${match.id}"`);
    expect(html).toContain('data-replay-index');
    match.players[0].bot = true;
    expect(home(arena, 'csrf')).not.toContain('data-replay=');
  });

  test('home live stage uses the configured transport and only replaces its board', () => {
    const match = createMatch('home-live', [player('a', 'Alpha'), player('b', 'Bravo')], 1000, null, [1, 2, 3, 4, 5, 6], undefined, V4);
    const arena = { store: { recent: () => [] }, active: new Map([[match.id, match]]) } as unknown as Arena;
    for (const transport of ['sse', 'websocket'] as const) {
      const html = home(arena, 'csrf', transport);
      expect(html).toContain(`data-watch="${match.id}" data-transport="${transport}"`);
      expect(html).toContain('id="match-content" data-board-only');
      expect(html).not.toContain('id="round-history"');
    }
  });

});
