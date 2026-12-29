#!/usr/bin/env node
/**
 * Builds the SVGs shown on the GitHub profile.
 *
 *   node scripts/generate.mjs            fetch the calendar, then render
 *   node scripts/generate.mjs --offline  render from data/contributions.json
 *
 * The data is the public contribution calendar: one count per day, the same
 * numbers anyone sees on github.com/<login>. Private contributions appear only
 * as counts, never as repository names, so nothing here can leak a private repo.
 *
 * Every SVG is self-contained (no fonts, no images, no scripts) because GitHub
 * serves README images through its camo proxy as <img>: CSS animations and SMIL
 * run there, JavaScript does not. Each animation runs from a "from" keyframe to
 * the element's own inline state, so a renderer without animation support, or a
 * visitor who asked for reduced motion, still gets the final picture.
 */

import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = join(ROOT, 'data', 'contributions.json');
const OUT_DIR = join(ROOT, 'assets', 'generated');
const LOGIN = process.env.GH_LOGIN ?? 'clementpep';

/* ------------------------------------------------------------------ fetch -- */

function token() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  return execSync('gh auth token', { encoding: 'utf8' }).trim();
}

async function graphql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { authorization: `bearer ${token()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) throw new Error(JSON.stringify(body.errors ?? body));
  return body.data;
}

const YEAR_QUERY = `query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    createdAt
    contributionsCollection(from: $from, to: $to) {
      contributionCalendar { weeks { contributionDays { date contributionCount } } }
    }
  }
}`;

async function fetchCalendar() {
  const now = new Date();
  const first = await graphql(YEAR_QUERY, {
    login: LOGIN,
    from: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString(),
    to: now.toISOString(),
  });
  const startYear = new Date(first.user.createdAt).getUTCFullYear();
  const byDate = new Map();

  // The API caps a collection at one year, so walk the account year by year.
  for (let year = startYear; year <= now.getUTCFullYear(); year++) {
    const data = year === now.getUTCFullYear() ? first : await graphql(YEAR_QUERY, {
      login: LOGIN,
      from: new Date(Date.UTC(year, 0, 1)).toISOString(),
      to: new Date(Date.UTC(year, 11, 31, 23, 59, 59)).toISOString(),
    });
    for (const week of data.user.contributionsCollection.contributionCalendar.weeks) {
      for (const day of week.contributionDays) {
        if (day.date.startsWith(year + '-') && day.date <= iso(now)) byDate.set(day.date, day.contributionCount);
      }
    }
  }

  const days = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, count]) => ({ date, count }));
  if (days[0]?.date !== startYear + '-01-01' || days.at(-1)?.date !== iso(now)) {
    throw new Error('Missing beginning or end of the contribution calendar');
  }
  return { login: LOGIN, generatedAt: now.toISOString(), days };
}

/* ------------------------------------------------------------------ stats -- */

const DAY_MS = 86_400_000;
const parse = (date) => new Date(`${date}T00:00:00Z`);
const iso = (d) => d.toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmt = (n) => n.toLocaleString('en-US');
const pretty = (date) => {
  const d = parse(date);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

export function computeStats({ days }) {
  if (!days.length) throw new Error('Empty contribution calendar');
  const today = days.at(-1).date;
  // Gaps in a failed fetch must never appear as days with zero activity.
  for (const [i, day] of days.entries()) {
    if (!Number.isSafeInteger(day.count) || day.count < 0 ||
        !/^\d{4}-\d{2}-\d{2}$/.test(day.date) || iso(parse(day.date)) !== day.date ||
        (i > 0 && parse(day.date) - parse(days[i - 1].date) !== DAY_MS)) {
      throw new Error('Invalid or incomplete contribution calendar');
    }
  }

  // The visible days and the headline use the exact same trailing window.
  // Align the first column with Sunday without adding any extra days.
  const lastYear = days.slice(-365);
  const firstDay = parse(lastYear[0].date).getUTCDay();
  const grid = lastYear.map((day, i) => ({
    ...day,
    week: Math.floor((firstDay + i) / 7),
    weekday: (firstDay + i) % 7,
  }));

  // Levels the way GitHub sets them: quartiles of the non-zero days.
  const nonZero = grid.map((d) => d.count).filter(Boolean).sort((a, b) => a - b);
  const q = (p) => nonZero[Math.min(nonZero.length - 1, Math.floor(p * nonZero.length))] ?? 1;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  for (const d of grid) d.level = d.count === 0 ? 0 : d.count <= cuts[0] ? 1 : d.count <= cuts[1] ? 2 : d.count <= cuts[2] ? 3 : 4;

  const total = lastYear.reduce((s, d) => s + d.count, 0);
  const active = lastYear.filter((d) => d.count > 0).length;
  const best = lastYear.reduce((a, b) => (b.count > a.count ? b : a));

  // Current streak tolerates an empty today: the day is not over yet.
  let i = days.length - 1;
  if (days[i].count === 0) i--;
  let current = 0;
  const currentEnd = days[i]?.date;
  while (i >= 0 && days[i].count > 0) {
    current++;
    i--;
  }
  const currentStart = current ? days[i + 1].date : null;

  let longest = { length: 0, start: null, end: null };
  let run = 0;
  days.forEach((d, k) => {
    run = d.count > 0 ? run + 1 : 0;
    if (run > longest.length) longest = { length: run, start: days[k - run + 1].date, end: d.date };
  });

  const years = new Map();
  for (const d of days) years.set(d.date.slice(0, 4), (years.get(d.date.slice(0, 4)) ?? 0) + d.count);
  const allTime = [...years.values()].reduce((a, b) => a + b, 0);

  // Monday-first average per weekday, over the visible window.
  const weekdaySum = Array(7).fill(0);
  const weekdayN = Array(7).fill(0);
  for (const d of lastYear) {
    const wd = (parse(d.date).getUTCDay() + 6) % 7;
    weekdaySum[wd] += d.count;
    weekdayN[wd]++;
  }
  const weekdays = weekdaySum.map((s, k) => s / Math.max(1, weekdayN[k]));

  const weeks = [];
  for (const d of grid) weeks[d.week] = (weeks[d.week] ?? 0) + d.count;

  return {
    today,
    grid,
    weeks,
    total,
    active,
    activeDays: lastYear.length,
    best,
    current: { length: current, start: currentStart, end: currentEnd },
    longest,
    years: [...years.entries()].map(([year, count]) => ({ year: Number(year), count })),
    allTime,
    weekdays,
  };
}

/* ----------------------------------------------------------------- themes -- */

export const THEMES = {
  dark: {
    bg: '#090d0f',
    panel: '#121618',
    border: '#493b34',
    text: '#f4efe7',
    muted: '#cec9c1',
    faint: '#b7afa6',
    accent: '#edb480',
    accentText: '#f5d7b3',
    levels: ['#2a2521', '#79422f', '#b2603c', '#e3955d', '#f5d7b3'],
  },
  light: {
    bg: '#fffaf3',
    panel: '#f5eee5',
    border: '#dfcfbf',
    text: '#241f1b',
    muted: '#54463d',
    faint: '#675447',
    accent: '#9a4921',
    accentText: '#85421d',
    levels: ['#e7ded2', '#fabf83', '#dc8950', '#b55c30', '#823718'],
  },
};

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans',Helvetica,Arial,sans-serif`;
const MONO = `ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,'Liberation Mono',monospace`;

function shade(hex, factor) {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(Math.min(255, v * factor)));
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const r1 = (n) => Math.round(n * 10) / 10;

/** Shared stylesheet: one set of "from" keyframes, final states live inline. */
function baseStyle(t, extra = '') {
  return `<style>
  text { font-family: ${FONT}; }
  .mono { font-family: ${MONO}; }
  .grow-y { transform-box: fill-box; transform-origin: 50% 100%; animation: grow-y 900ms cubic-bezier(.22,1,.36,1) both; }
  .grow-x { transform-box: fill-box; transform-origin: 0% 50%; animation: grow-x 1100ms cubic-bezier(.22,1,.36,1) both; }
  .lift { animation: lift 900ms cubic-bezier(.22,1,.36,1) both; }
  .roll { animation: roll 1800ms cubic-bezier(.16,1,.3,1) both; }
  .fade { animation: fade 700ms ease-out both; }
  .pop { transform-box: fill-box; transform-origin: center; animation: pop 500ms cubic-bezier(.34,1.56,.64,1) both; }
  .draw { stroke-dasharray: 1; animation: draw 2200ms cubic-bezier(.65,0,.35,1) both; }
  .ring { animation: ring 1800ms cubic-bezier(.16,1,.3,1) both; }
  .pulse { animation: pulse 1.6s ease-in-out infinite; }
  .glow { transform-box: fill-box; transform-origin: center; animation: glow 2.4s ease-out infinite; }
  @keyframes grow-y { from { transform: scaleY(0); } }
  @keyframes grow-x { from { transform: scaleX(0); } }
  @keyframes lift { from { transform: translateY(0); } }
  @keyframes roll { from { transform: translateY(0); } }
  @keyframes fade { from { opacity: 0; } }
  @keyframes pop { from { transform: scale(0); opacity: 0; } }
  @keyframes draw { from { stroke-dashoffset: 1; } }
  @keyframes ring { from { stroke-dashoffset: 100; } }
  @keyframes pulse { 50% { opacity: .25; } }
  @keyframes glow { 0% { transform: scale(1); opacity: .9; } 100% { transform: scale(2.6); opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
  ${extra}
</style>`;
}

function svg(width, height, t, body, title, extraStyle = '') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
${baseStyle(t, extraStyle)}
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${t.bg}" stroke="${t.border}"/>
${body}
</svg>
`;
}

/**
 * A number drawn as slot-machine reels: each digit is a column of 0-9 twice,
 * clipped to one cell, that spins down and lands on its value.
 */
let clipSeq = 0;
function rollingNumber(value, x, y, size, color, delay, anchor = 'start') {
  const text = fmt(value);
  const digitW = size * 0.62;
  const sepW = size * 0.3;
  const width = [...text].reduce((w, ch) => w + (ch === ',' ? sepW : digitW), 0);
  let cx = anchor === 'middle' ? x - width / 2 : anchor === 'end' ? x - width : x;
  const lh = size * 1.1;
  const parts = [];
  [...text].forEach((ch, k) => {
    if (ch === ',') {
      parts.push(`<text x="${r1(cx + sepW / 2)}" y="${y}" font-size="${size}" font-weight="600" fill="${color}" text-anchor="middle">,</text>`);
      cx += sepW;
      return;
    }
    const id = `c${++clipSeq}`;
    const digit = Number(ch);
    const column = Array.from({ length: 20 }, (_, n) => `<text x="${r1(cx + digitW / 2)}" y="${r1(y + n * lh)}" font-size="${size}" font-weight="600" fill="${color}" text-anchor="middle">${n % 10}</text>`).join('');
    parts.push(`<clipPath id="${id}"><rect x="${r1(cx)}" y="${r1(y - size * 0.95)}" width="${r1(digitW)}" height="${r1(size * 1.22)}"/></clipPath>
<g clip-path="url(#${id})"><g class="roll" style="transform:translateY(${r1(-(10 + digit) * lh)}px);animation-delay:${delay + k * 90}ms">${column}</g></g>`);
    cx += digitW;
  });
  return parts.join('\n');
}

/* ----------------------------------------------------------------- header -- */

const TAGLINES = [
  'Head of AI @ Snetor — strategy and the code',
  'Agentic AI · LLM gateway · Azure landing zone',
  'Building the AI platform of a trading group',
];

function header(s, t) {
  const W = 1200;
  const H = 300;
  const fs = 21;
  const charW = fs * 0.6;
  const period = 4.2;
  const cycle = period * TAGLINES.length;

  // Typewriter: a clip rect widened one character at a time, by discrete SMIL
  // values. textLength pins the advance so the cursor lands on the glyphs
  // whatever monospace font the visitor's system substitutes.
  const typing = TAGLINES.map((line, k) => {
    const n = line.length;
    const keyTimes = [];
    const widths = [];
    const typeEnd = 1.5;
    const holdEnd = 3.6;
    const eraseEnd = 4.0;
    const at = (sec) => (k * period + sec) / cycle;
    keyTimes.push(0);
    widths.push(0);
    for (let c = 1; c <= n; c++) {
      keyTimes.push(at((typeEnd * c) / n));
      widths.push(c * charW);
    }
    for (let c = n - 1; c >= 0; c -= 3) {
      keyTimes.push(at(holdEnd + ((eraseEnd - holdEnd) * (n - c)) / n));
      widths.push(c * charW);
    }
    keyTimes.push(at(eraseEnd + 0.01));
    widths.push(0);
    keyTimes.push(1);
    widths.push(0);
    // keyTimes must start at 0 and increase; phrase k>0 is hidden before its slot.
    const clean = keyTimes.map((v, i) => [Math.min(1, Math.max(0, v)), widths[i]]);
    const kt = [];
    const vw = [];
    for (const [time, w] of clean) {
      if (kt.length && time <= kt.at(-1)) continue;
      kt.push(time);
      vw.push(w);
    }
    const id = `type${k}`;
    return {
      clip: `<clipPath id="${id}"><rect x="64" y="${168 - fs}" height="${fs * 1.5}" width="0"><animate attributeName="width" dur="${cycle}s" repeatCount="indefinite" calcMode="discrete" keyTimes="${kt.map((v) => r1(v * 1000) / 1000).join(';')}" values="${vw.map(r1).join(';')}"/></rect></clipPath>`,
      text: `<text class="mono" x="64" y="168" font-size="${fs}" fill="${t.accentText}" textLength="${r1(n * charW)}" lengthAdjust="spacingAndGlyphs" clip-path="url(#${id})">${esc(line)}</text>`,
      cursorX: { kt, vw },
    };
  });

  // One cursor follows whichever phrase is on screen.
  const ckt = [];
  const cvx = [];
  typing.forEach(({ cursorX }, k) => {
    cursorX.kt.forEach((time, i) => {
      const inSlot = time >= k / TAGLINES.length && time < (k + 1) / TAGLINES.length;
      if (!inSlot && !(k === 0 && time === 0)) return;
      if (ckt.length && time <= ckt.at(-1)) return;
      ckt.push(time);
      cvx.push(64 + cursorX.vw[i] + 2);
    });
  });
  ckt.push(1);
  cvx.push(66);

  // Right side: the last 26 weeks of the real calendar, popping in as a wave.
  const weeks = 26;
  const pitch = 17.5;
  const cell = 14;
  const gx = W - 64 - weeks * pitch + (pitch - cell);
  const gy = 74;
  const lastWeek = s.grid.at(-1).week;
  const cells = s.grid
    .filter((d) => d.week > lastWeek - weeks)
    .map((d) => {
      const col = d.week - (lastWeek - weeks + 1);
      const x = gx + col * pitch;
      const y = gy + d.weekday * pitch;
      const isToday = d.date === s.today;
      const delay = 300 + (col + d.weekday) * 28;
      const rect = `<rect class="pop" style="animation-delay:${delay}ms" x="${r1(x)}" y="${r1(y)}" width="${cell}" height="${cell}" rx="3" fill="${t.levels[d.level]}"><title>${esc(`${d.count} contributions on ${pretty(d.date)}`)}</title></rect>`;
      const ring = isToday
        ? `<rect class="glow" style="animation-delay:${delay + 600}ms" x="${r1(x)}" y="${r1(y)}" width="${cell}" height="${cell}" rx="3" fill="none" stroke="${t.accent}" stroke-width="1.5"/>`
        : '';
      return rect + ring;
    })
    .join('\n');

  const body = `
${typing.map((p) => p.clip).join('\n')}
<text class="mono fade" x="64" y="66" font-size="13" letter-spacing="2.5" fill="${t.muted}">GENAI · AGENTIC AI · PLATFORM ENGINEERING</text>
<text class="fade" style="animation-delay:150ms" x="62" y="124" font-size="52" font-weight="700" letter-spacing="-1" fill="${t.text}">Clément Peponnet</text>
${typing.map((p) => p.text).join('\n')}
<rect x="66" y="${168 - fs + 2}" width="2.5" height="${fs + 4}" fill="${t.accent}">
  <animate attributeName="x" dur="${cycle}s" repeatCount="indefinite" calcMode="discrete" keyTimes="${ckt.map((v) => r1(v * 1000) / 1000).join(';')}" values="${cvx.map(r1).join(';')}"/>
  <animate attributeName="opacity" dur="1s" repeatCount="indefinite" calcMode="discrete" keyTimes="0;0.5" values="1;0"/>
</rect>
<g class="fade" style="animation-delay:500ms">
  <circle class="pulse" cx="70" cy="226" r="5" fill="${t.accent}"/>
  <text class="mono" x="84" y="231" font-size="14.5" fill="${t.text}">${s.current.length}-day streak</text>
  <text class="mono" x="${84 + (`${s.current.length}-day streak`.length + 2) * 8.7}" y="231" font-size="14.5" fill="${t.muted}">${fmt(s.total)} contributions in the last 12 months</text>
</g>
${cells}
<text class="mono fade" style="animation-delay:1200ms" x="${W - 64}" y="${gy + 7 * pitch + 18}" font-size="11.5" fill="${t.faint}" text-anchor="end">last 26 weeks · updated ${pretty(s.today)}</text>`;

  return svg(W, H, t, body, `Clément Peponnet — Head of AI at Snetor. ${s.current.length}-day streak, ${fmt(s.total)} contributions in the last 12 months.`);
}

/* ------------------------------------------------------------------ stats -- */

function stats(s, t) {
  const W = 1200;
  const H = 470;
  const pad = 40;
  const gap = 20;
  const tileW = (W - pad * 2 - gap * 3) / 4;
  const tileH = 158;
  const ty = 36;

  const pct = Math.round((s.active / s.activeDays) * 100);
  const tiles = [
    { label: 'CONTRIBUTIONS', value: s.total, sub: `last 12 months · ${fmt(s.allTime)} all-time` },
    { label: 'CURRENT STREAK', value: s.current.length, unit: 'days', sub: s.current.start ? `since ${pretty(s.current.start)}` : 'starts today' },
    { label: 'LONGEST STREAK', value: s.longest.length, unit: 'days', sub: `${pretty(s.longest.start)} → ${pretty(s.longest.end)}` },
    { label: 'BEST DAY', value: s.best.count, unit: 'contributions', sub: pretty(s.best.date) },
  ];

  const tileSvg = tiles
    .map((tile, k) => {
      const x = pad + k * (tileW + gap);
      const delay = 200 + k * 140;
      const digits = fmt(tile.value).length;
      const unitX = x + 24 + digits * 48 * 0.62 - (fmt(tile.value).split(',').length - 1) * 48 * 0.32 + 8;
      const flame =
        k === 1
          ? `<g class="pulse" transform="translate(${r1(x + tileW - 44)} ${ty + 24})"><path d="M10 0c1 5 6 7 6 13a8 8 0 0 1-16 0c0-3 1.5-5 3.5-6.5C4 9 5.5 10 7 10 6 7 7 3 10 0z" fill="${t.accent}"/></g>`
          : '';
      return `<g class="fade" style="animation-delay:${delay}ms">
  <rect x="${r1(x)}" y="${ty}" width="${r1(tileW)}" height="${tileH}" rx="10" fill="${t.panel}" stroke="${t.border}"/>
  <text class="mono" x="${r1(x + 24)}" y="${ty + 36}" font-size="12" letter-spacing="1.8" fill="${t.muted}">${tile.label}</text>
  ${flame}
</g>
${rollingNumber(tile.value, r1(x + 24), ty + 96, 48, t.text, delay + 100)}
${tile.unit ? `<text class="fade" style="animation-delay:${delay + 900}ms" x="${r1(unitX)}" y="${ty + 96}" font-size="16" fill="${t.muted}">${tile.unit}</text>` : ''}
<text class="fade" style="animation-delay:${delay + 300}ms" x="${r1(x + 24)}" y="${ty + 132}" font-size="13.5" fill="${t.faint}">${esc(tile.sub)}</text>`;
    })
    .join('\n');

  // Weekly sparkline with an active-days ring at its left.
  const sy = ty + tileH + 36;
  const sh = 190;
  const ringCx = pad + 92;
  const ringCy = sy + sh / 2 + 6;
  const ring = `<g class="fade" style="animation-delay:600ms">
  <rect x="${pad}" y="${sy}" width="${W - pad * 2}" height="${sh + 26}" rx="10" fill="${t.panel}" stroke="${t.border}"/>
  <circle cx="${ringCx}" cy="${ringCy}" r="58" fill="none" stroke="${t.levels[0]}" stroke-width="12"/>
</g>
<circle class="ring" style="animation-delay:700ms;stroke-dashoffset:${100 - pct}" cx="${ringCx}" cy="${ringCy}" r="58" fill="none" stroke="${t.accent}" stroke-width="12" stroke-linecap="round" pathLength="100" stroke-dasharray="100" transform="rotate(-90 ${ringCx} ${ringCy})"/>
${rollingNumber(pct, ringCx - 8, ringCy + 12, 34, t.text, 800, 'middle')}
<text x="${ringCx + 26}" y="${ringCy + 12}" font-size="18" fill="${t.muted}">%</text>
<text class="mono" x="${ringCx}" y="${sy + 34}" font-size="12" letter-spacing="1.8" fill="${t.muted}" text-anchor="middle">ACTIVE DAYS</text>
<text x="${ringCx}" y="${ringCy + 90}" font-size="13.5" fill="${t.faint}" text-anchor="middle">${s.active} of ${s.activeDays} days</text>`;

  const cx0 = pad + 220;
  const cx1 = W - pad - 28;
  const cy0 = sy + 58;
  const cy1 = sy + sh - 4;
  const maxW = Math.max(...s.weeks);
  const pts = s.weeks.map((v, k) => [cx0 + ((cx1 - cx0) * k) / (s.weeks.length - 1), cy1 - ((cy1 - cy0) * v) / maxW]);
  // Monotone-ish smoothing: a Catmull-Rom spline converted to cubic Béziers.
  let d = `M${r1(pts[0][0])},${r1(pts[0][1])}`;
  for (let k = 0; k < pts.length - 1; k++) {
    const p0 = pts[Math.max(0, k - 1)];
    const p1 = pts[k];
    const p2 = pts[k + 1];
    const p3 = pts[Math.min(pts.length - 1, k + 2)];
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, Math.min(cy1, p1[1] + (p2[1] - p0[1]) / 6)];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, Math.min(cy1, p2[1] - (p3[1] - p1[1]) / 6)];
    d += ` C${r1(c1[0])},${r1(c1[1])} ${r1(c2[0])},${r1(c2[1])} ${r1(p2[0])},${r1(p2[1])}`;
  }
  const area = `${d} L${r1(cx1)},${cy1} L${r1(cx0)},${cy1} Z`;
  const peakK = s.weeks.indexOf(maxW);
  const [px, py] = pts[peakK];
  const peakWeek = s.grid.find((g) => g.week === peakK);

  const monthTicks = [];
  let lastMonth = -1;
  for (const g of s.grid) {
    if (g.weekday !== 0) continue;
    const m = parse(g.date).getUTCMonth();
    if (m !== lastMonth && parse(g.date).getUTCDate() <= 7) {
      const x = cx0 + ((cx1 - cx0) * g.week) / (s.weeks.length - 1);
      monthTicks.push(`<text x="${r1(x)}" y="${cy1 + 20}" font-size="11.5" fill="${t.faint}" text-anchor="middle">${MONTHS[m]}</text>`);
    }
    lastMonth = m;
  }

  const spark = `<defs><linearGradient id="area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.accent}" stop-opacity=".35"/><stop offset="1" stop-color="${t.accent}" stop-opacity="0"/></linearGradient></defs>
<text class="mono fade" style="animation-delay:700ms" x="${cx0}" y="${sy + 34}" font-size="12" letter-spacing="1.8" fill="${t.muted}">CONTRIBUTIONS PER WEEK · LAST 365 DAYS</text>
${[0.5, 1].map((f) => `<line x1="${cx0}" x2="${cx1}" y1="${r1(cy1 - (cy1 - cy0) * f)}" y2="${r1(cy1 - (cy1 - cy0) * f)}" stroke="${t.border}" stroke-dasharray="3 5"/><text x="${cx1 + 6}" y="${r1(cy1 - (cy1 - cy0) * f + 4)}" font-size="11" fill="${t.faint}">${Math.round(maxW * f)}</text>`).join('')}
<line x1="${cx0}" x2="${cx1}" y1="${cy1}" y2="${cy1}" stroke="${t.border}"/>
<path class="fade" style="animation-delay:1800ms;animation-duration:1200ms" d="${area}" fill="url(#area)"/>
<path class="draw" style="animation-delay:800ms" d="${d}" fill="none" stroke="${t.accent}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" pathLength="1"/>
<circle class="pop" style="animation-delay:2900ms" cx="${r1(px)}" cy="${r1(py)}" r="5" fill="${t.accent}" stroke="${t.bg}" stroke-width="2"/>
<g class="fade" style="animation-delay:3000ms"><text x="${r1(px - 10)}" y="${r1(py + 4)}" font-size="12.5" font-weight="600" fill="${t.text}" text-anchor="end">${fmt(maxW)} in the week of ${pretty(peakWeek.date)}</text></g>
${monthTicks.join('\n')}`;

  return svg(W, H, t, tileSvg + ring + spark, `${fmt(s.total)} contributions in the last 12 months; current streak ${s.current.length} days; longest ${s.longest.length} days; best day ${s.best.count}.`);
}

/* ----------------------------------------------------------------- rhythm -- */

function growth(s, t) {
  const W = 590;
  const H = 320;
  const years = s.years.filter((y) => y.count >= 10);
  const max = Math.max(...years.map((y) => y.count));
  const x0 = 48;
  const x1 = W - 40;
  const base = H - 52;
  const top = 112;
  const bw = Math.min(96, ((x1 - x0) / years.length) * 0.55);
  const step = (x1 - x0) / years.length;
  const last = years.at(-1);
  const prev = years.at(-2);
  const ratio = prev ? last.count / prev.count : 0;
  const isCurrent = (y) => y.year === Number(s.today.slice(0, 4));

  const bars = years
    .map((y, k) => {
      const h = Math.max(3, ((base - top) * y.count) / max);
      const x = x0 + step * k + (step - bw) / 2;
      const delay = 400 + k * 220;
      return `<rect class="grow-y" style="animation-delay:${delay}ms" x="${r1(x)}" y="${r1(base - h)}" width="${r1(bw)}" height="${r1(h)}" rx="5" fill="${t.levels[Math.min(4, k + 5 - years.length)] ?? t.levels[4]}"/>
<text class="fade" style="animation-delay:${delay + 700}ms" x="${r1(x + bw / 2)}" y="${r1(base - h - 10)}" font-size="15" font-weight="600" fill="${t.text}" text-anchor="middle">${fmt(y.count)}</text>
<text x="${r1(x + bw / 2)}" y="${base + 24}" font-size="13" fill="${t.muted}" text-anchor="middle">${y.year}${isCurrent(y) ? ' YTD' : ''}</text>`;
    })
    .join('\n');

  const badge = ratio >= 1.5
    ? `<g class="pop" style="animation-delay:1500ms"><rect x="${W - 40 - 120}" y="28" width="120" height="34" rx="17" fill="${t.accent}" fill-opacity=".16" stroke="${t.accent}"/><text x="${W - 40 - 60}" y="51" font-size="16" font-weight="700" fill="${t.accentText}" text-anchor="middle">×${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)} vs ${prev.year}</text></g>`
    : '';

  const body = `<text class="mono" x="40" y="50" font-size="12" letter-spacing="1.8" fill="${t.muted}">CONTRIBUTIONS PER YEAR</text>
<text x="40" y="78" font-size="14" fill="${t.faint}">${fmt(s.allTime)} since joining GitHub</text>
${badge}
<line x1="${x0}" x2="${x1}" y1="${base}" y2="${base}" stroke="${t.border}"/>
${bars}`;
  return svg(W, H, t, body, `Contributions per year: ${years.map((y) => `${y.year} ${y.count}`).join(', ')}.`);
}

function weekdays(s, t) {
  const W = 590;
  const H = 320;
  const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const max = Math.max(...s.weekdays);
  const top = names[s.weekdays.indexOf(max)];
  const x0 = 92;
  const x1 = W - 96;
  const rowH = 27;
  const y0 = 104;
  const rows = s.weekdays
    .map((v, k) => {
      const w = Math.max(3, ((x1 - x0) * v) / max);
      const y = y0 + k * rowH;
      const level = v === max ? 4 : v >= max * 0.66 ? 3 : v >= max * 0.33 ? 2 : 1;
      const delay = 300 + k * 110;
      return `<text x="${x0 - 14}" y="${y + 14}" font-size="13" fill="${t.muted}" text-anchor="end">${names[k]}</text>
<rect class="grow-x" style="animation-delay:${delay}ms" x="${x0}" y="${y}" width="${r1(w)}" height="18" rx="4" fill="${t.levels[level]}"/>
<text class="fade" style="animation-delay:${delay + 800}ms" x="${r1(x0 + w + 10)}" y="${y + 14}" font-size="13" font-weight="600" fill="${t.text}">${v.toFixed(1)}</text>`;
    })
    .join('\n');
  const body = `<text class="mono" x="40" y="50" font-size="12" letter-spacing="1.8" fill="${t.muted}">AVERAGE PER WEEKDAY</text>
<text x="40" y="78" font-size="14" fill="${t.faint}">Busiest: ${top} · weekends included</text>
${rows}`;
  return svg(W, H, t, body, `Average contributions per weekday, busiest ${top}.`);
}

/* --------------------------------------------------------------- skyline -- */

/**
 * The profile uses an image link, so each face is projected here rather than
 * relying on JavaScript in the README. A shared, sloping week axis and a
 * seven-row weekday axis give every contribution day its own solid.
 */
export function skyline(s, t) {
  const W = 1200;
  const ux = 19, uy = 5, vx = -10, vy = 9;
  const left = 131, maxHeight = 154;
  const peak = s.grid.find(d => d.date === s.best.date);
  // Move the label to the far side if it would otherwise run off the edge.
  // Reserve its headroom even when the peak is in one of the first weeks.
  const px = left + (peak.week + .5) * ux + (peak.weekday + .5) * vx;
  const direction = px < 720 ? 1 : -1;
  const tx = r1(px + direction * 70);
  const labelLeft = direction > 0 ? px : tx - 370;
  const baseline = r1(276 - maxHeight - 30 + Math.max(0, labelLeft - left) * uy / ux);
  const extra = Math.max(0, Math.ceil(175 - baseline));
  const top = 276 + extra;
  const H = 650 + extra;
  const coords = (week, day) => [left + week * ux + day * vx, top + week * uy + day * vy];
  const height = count => count === 0 ? 2 : 5 + (maxHeight - 5) * Math.sqrt(count / s.best.count);
  const position = v => v.map(r1).join(',');
  const edge = (origin, dx, dy) => position([origin[0] + dx, origin[1] + dy]);
  const title = `${fmt(s.total)} contributions over ${s.activeDays} days. ${s.active} active days. ${s.current.length}-day streak. Peak of ${s.best.count} on ${pretty(s.best.date)}.`;
  const dates = `${pretty(s.grid[0].date)} – ${pretty(s.today)}`;

  // Side planes share the same light source. Definitions are reused for all
  // 365 days instead of emitting a gradient for every individual face.
  const surfaces = t.levels.map((color, i) => `
    <linearGradient id="face${i}" x2="0" y2="1">
      <stop stop-color="${shade(color, 1.01)}"/>
      <stop offset=".18" stop-color="${shade(color, .89)}"/>
      <stop offset="1" stop-color="${shade(color, .60)}"/>
    </linearGradient>
    <linearGradient id="side${i}" x2="0" y2="1">
      <stop stop-color="${shade(color, .71)}"/>
      <stop offset=".62" stop-color="${shade(color, .44)}"/>
      <stop offset="1" stop-color="${shade(color, .53)}"/>
    </linearGradient>
    <linearGradient id="cap${i}" x2="1" y2="1">
      <stop stop-color="${shade(color, 1.38)}"/>
      <stop offset="1" stop-color="${color}"/>
    </linearGradient>`).join('');

  // Back-to-front paint order prevents the sides of distant columns from
  // showing through closer ones. Leave a fine seam between neighbouring days.
  const cells = [...s.grid].sort((a, b) => a.week + a.weekday - (b.week + b.weekday) || a.week - b.week);
  const gap = .045;
  const prisms = cells.map(d => {
    const h = height(d.count);
    const a = coords(d.week + gap, d.weekday + gap);
    const b = coords(d.week + 1 - gap, d.weekday + gap);
    const c = coords(d.week + 1 - gap, d.weekday + 1 - gap);
    const e = coords(d.week + gap, d.weekday + 1 - gap);
    const vertices = [a, b, c, e].map(p => edge(p, 0, -h));
    const label = `${pretty(d.date)} · ${fmt(d.count)} ${d.count === 1 ? 'contribution' : 'contributions'}`;
    return `<g><title>${label}</title><path d="M${vertices[3]}L${vertices[2]} ${position(c)} ${position(e)}Z" fill="url(#face${d.level})"/><path d="M${vertices[1]}L${vertices[2]} ${position(c)} ${position(b)}Z" fill="url(#side${d.level})"/><path d="M${vertices.join('L')}Z" fill="url(#cap${d.level})" stroke="#fff1df" stroke-opacity=".33" stroke-width=".7"/></g>`;
  }).join('\n');

  const monthTicks = [];
  for (const day of s.grid) {
    if (!day.date.endsWith('-01')) continue;
    const week = day.week + day.weekday / 7;
    const [x, y] = coords(week, 7);
    const label = MONTHS[parse(day.date).getUTCMonth()];
    const alternate = monthTicks.length % 2 ? ' class="alternate"' : '';
    monthTicks.push(`<g transform="translate(${r1(x)} ${r1(y + 4)})">
      <path d="M0 0v9" stroke="${t.faint}" stroke-opacity=".75" stroke-linecap="round"/>
      <text${alternate} y="32" fill="${t.muted}" text-anchor="middle">${label}</text>
    </g>`);
  }

  const [, base] = coords(peak.week + .5, peak.weekday + .5);
  const py = r1(base - height(peak.count));
  const ty = r1(baseline + extra);
  const leader = s.best.count === 0 ? '' : `
    <path d="M${px} ${py} V${r1(ty + 15)} q0 -14 ${direction * 14} -14 H${r1(tx - direction * 12)}" stroke="${t.accentText}" fill="none" stroke-width="1.5"/>
    <circle cx="${px}" cy="${py}" r="8" fill="${t.bg}" stroke="${t.accentText}" stroke-width="1.5"/>
    <circle cx="${px}" cy="${py}" r="3.5" fill="${t.accentText}"/>
    <g text-anchor="${direction === 1 ? 'start' : 'end'}" transform="translate(${tx} ${ty})">
      <text class="day" y="-19" fill="${t.muted}">${pretty(peak.date)}</text>
      <text class="value" y="6" fill="${t.accentText}">${fmt(peak.count)} ${peak.count === 1 ? 'contribution' : 'contributions'}</text>
    </g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<defs>
  <style>
    text { font-family: ${FONT}; }
    .serif { font-family: Georgia, 'Times New Roman', serif; font-weight: normal; }
    .months { font-size: 17px; }
    .day { font-size: 17px; }
    .value { font-size: 20px; font-weight: 500; }
    .compact { display: none; }
    @media (max-width: 610px) {
      .compact { display: inline; }
      .wide, .alternate { display: none; }
      .months { font-size: 34px; }
      .day { font-size: 34px; transform: translateY(-16px); }
      .value { font-size: 36px; }
    }
  </style>
  <radialGradient id="ambient" cx="70%" cy="70%" r="80%">
    <stop stop-color="${t.accent}" stop-opacity=".13"/>
    <stop offset="1" stop-color="${t.accent}" stop-opacity="0"/>
  </radialGradient>${surfaces}
</defs>
<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="33" fill="${t.bg}"/>
<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="33" fill="url(#ambient)" stroke="${t.border}" stroke-width="1.5"/>
<g class="wide">
  <text class="serif" x="48" y="72" font-size="52" fill="${t.accentText}">${fmt(s.total)}<tspan font-size="38" fill="${t.text}"> contributions</tspan></text>
  <text x="50" y="106" font-size="19" fill="${t.muted}">${dates}</text>
  <g text-anchor="end">
    <text class="serif" x="925" y="70" font-size="46" fill="${t.accentText}">${s.active}</text>
    <text x="925" y="103" font-size="19" fill="${t.muted}">active days</text>
    <text class="serif" x="1148" y="70" font-size="46" fill="${t.accentText}">${s.current.length}<tspan font-size="28"> ${s.current.length === 1 ? 'day' : 'days'}</tspan></text>
    <text x="1148" y="103" font-size="19" fill="${t.muted}">current streak</text>
  </g>
</g>
<g class="compact">
  <text class="serif" x="42" y="85" font-size="78" fill="${t.accentText}">${fmt(s.total)}<tspan font-size="51" fill="${t.text}"> contributions</tspan></text>
  <text x="1145" y="51" font-size="38" text-anchor="end" fill="${t.muted}">${s.active} active days</text>
  <text x="1145" y="98" font-size="38" text-anchor="end" fill="${t.muted}">${s.current.length}-day streak</text>
</g>
${prisms}
<g class="months">${monthTicks.join('\n')}</g>
${leader}
</svg>
`;
}

/* ------------------------------------------------------------------- main -- */

async function main() {
  const offline = process.argv.includes('--offline');
  let data;
  if (offline) {
    data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
  } else {
    data = await fetchCalendar();
  }

  const s = computeStats(data);
  if (!offline) {
    mkdirSync(dirname(DATA_FILE), { recursive: true });
    writeFileSync(DATA_FILE, `${JSON.stringify(data)}\n`);
  }
  mkdirSync(OUT_DIR, { recursive: true });
  for (const [name, theme] of Object.entries(THEMES)) {
    clipSeq = 0;
    writeFileSync(join(OUT_DIR, `header-${name}.svg`), header(s, theme));
    writeFileSync(join(OUT_DIR, `stats-${name}.svg`), stats(s, theme));
    writeFileSync(join(OUT_DIR, `growth-${name}.svg`), growth(s, theme));
    writeFileSync(join(OUT_DIR, `weekdays-${name}.svg`), weekdays(s, theme));
    writeFileSync(join(OUT_DIR, `skyline-${name}.svg`), skyline(s, theme));
  }

  console.log(
    JSON.stringify({
      today: s.today,
      total: s.total,
      allTime: s.allTime,
      active: `${s.active}/${s.activeDays}`,
      current: s.current,
      longest: s.longest,
      best: s.best,
      years: s.years,
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
