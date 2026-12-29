import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeStats, skyline, THEMES } from './generate.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const snapshot = JSON.parse(read('data/contributions.json'));
const stats = computeStats(snapshot);

test('the total, every visible day and its coordinates use one rolling window', () => {
  const actual = snapshot.days.slice(-365);
  assert.equal(stats.today, snapshot.generatedAt.slice(0, 10));
  assert.equal(stats.total, actual.reduce((total, d) => total + d.count, 0));
  assert.equal(stats.active, actual.filter(d => d.count > 0).length);
  assert.equal(stats.best.count, Math.max(...actual.map(d => d.count)));
  assert.deepEqual(stats.grid.map(({date, count}) => ({date, count})), actual);
  const positions = new Set();
  for (const d of stats.grid) {
    assert.equal(d.weekday, new Date(d.date).getUTCDay());
    positions.add(d.week * 7 + d.weekday);
  }
  assert.equal(positions.size, 365);
});

test('the leap day belongs to the streak, an empty today keeps it running', () => {
  const days = [
    { date: '2024-02-28', count: 1 },
    { date: '2024-02-29', count: 3 },
    { date: '2024-03-01', count: 0 },
  ];
  const sample = computeStats({days});
  assert.equal(sample.current.length, 2);
  assert.deepEqual(sample.best, days[1]);
  assert.throws(() => computeStats({days: [days[0], days[2]]}));
  assert.throws(() => computeStats({days: [days[0], days[0]]}));
  assert.throws(() => computeStats({days: [{...days[0], count: -1}]}));
  assert.throws(() => computeStats({days: []}));
});

for (const [mode, colors] of Object.entries(THEMES)) {
  test(mode + ' profile image matches the snapshot and draws three faces per day', () => {
    const svg = skyline(stats, colors);
    assert.equal(svg, read('assets/generated/skyline-' + mode + '.svg'));
    assert.equal(svg.match(/<g><title>/g).length, stats.grid.length);
    assert.equal(svg.match(/fill="url\(#(?:face|side|cap)/g).length, stats.grid.length * 3);
    assert.doesNotMatch(svg, /NaN|Infinity|<script|<image|\bhref=/i);
  });
}
