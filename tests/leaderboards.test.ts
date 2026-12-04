/**
 * The curated leaderboard files the wizard reads: kept at the top 3, ranked 1..3, and the aliases
 * still reach the gateway ids they were written for (suffix-anchored matching is easy to miss).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadLeaderboard, matchLeaderboard, type LeaderboardKind } from '../src/gateways/leaderboards.js';

const KINDS: LeaderboardKind[] = ['text-to-image', 'image-to-video', 'text-to-video'];

describe('leaderboards', () => {
  for (const kind of KINDS) {
    it(`${kind} holds exactly the top 3, in rank order`, async () => {
      const lb = await loadLeaderboard(kind);
      assert.equal(lb.leaderboard, kind);
      assert.deepEqual(lb.models.map((m) => m.rank), [1, 2, 3]);
      assert.match(lb.captured, /^\d{4}-\d{2}-\d{2}$/);
    });
  }

  it('matches OpenRouter and fal ids, variants included', async () => {
    const t2i = await loadLeaderboard('text-to-image');
    assert.equal(matchLeaderboard(t2i, 'openai/gpt-image-2.6-sunburst')?.rank, 1);
    assert.equal(matchLeaderboard(t2i, 'openai/gpt-image-2.6/flare/text-to-image')?.rank, 3);
    assert.equal(matchLeaderboard(t2i, 'openai/gpt-image-2.6/flare/edit'), null);

    const t2v = await loadLeaderboard('text-to-video');
    assert.equal(matchLeaderboard(t2v, 'alibaba/wan-3.0/text-to-video')?.rank, 1);
    assert.equal(matchLeaderboard(t2v, 'alibaba/wan-3.0-prime/text-to-video'), null);
    assert.equal(matchLeaderboard(t2v, 'minimax/h3/text-to-video')?.rank, 3);
    assert.equal(matchLeaderboard(t2v, 'minimax/hailuo-3-max'), null);

    const i2v = await loadLeaderboard('image-to-video');
    assert.equal(matchLeaderboard(i2v, 'bytedance/seedance-2.5')?.rank, 2);
    assert.equal(matchLeaderboard(i2v, 'bytedance/seedance-2.5/us/image-to-video')?.rank, 2);
    assert.equal(matchLeaderboard(i2v, 'bytedance/seedance-2.5-flash'), null);
  });
});
