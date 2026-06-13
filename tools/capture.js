// Drives tuitime through a real PTY and captures frames as SVG screenshots.
//
//   node tools/capture.js
//
// Expects demo repos under /tmp/tuitime-demo (or TUITIME_DEMO_ROOT).
// Writes docs/*.svg; convert to PNG with tools/svg2png.sh.
import pty from 'node-pty';
import xterm from '@xterm/headless';
import { writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const { Terminal } = xterm;
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEMO_ROOT = process.env.TUITIME_DEMO_ROOT || '/tmp/tuitime-demo';
const COLS = 150;
const ROWS = 42;

// one-dark-ish palette
const BASE16 = [
  '#3b4048', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf',
  '#5c6370', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff',
];
const DEFAULT_FG = '#abb2bf';
const DEFAULT_BG = '#15171c';

function pal(n) {
  if (n < 16) return BASE16[n];
  if (n < 232) {
    const v = n - 16;
    const lv = [0, 95, 135, 175, 215, 255];
    return rgb(lv[Math.floor(v / 36)], lv[Math.floor((v % 36) / 6)], lv[v % 6]);
  }
  const g = 8 + (n - 232) * 10;
  return rgb(g, g, g);
}
const rgb = (r, g, b) =>
  '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');

function fgOf(cell) {
  if (cell.isFgRGB()) {
    const c = cell.getFgColor();
    return rgb((c >> 16) & 255, (c >> 8) & 255, c & 255);
  }
  if (cell.isFgPalette()) return pal(cell.getFgColor());
  return DEFAULT_FG;
}
function bgOf(cell) {
  if (cell.isBgRGB()) {
    const c = cell.getBgColor();
    return rgb((c >> 16) & 255, (c >> 8) & 255, c & 255);
  }
  if (cell.isBgPalette()) return pal(cell.getBgColor());
  return null;
}

// NBSP instead of space: SVG viewers collapse space runs regardless of
// xml:space, which stretches textLength-constrained tspans.
const esc = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/ /g, ' ');

const FONT = 13;
const CW = 7.8; // monospace advance at 13px
const LH = 17;
const PAD = 14;
const CHROME = 34;

function frameToSvg(term, title) {
  const buf = term.buffer.active;
  const w = COLS * CW + PAD * 2;
  const h = ROWS * LH + PAD * 2 + CHROME;
  const rects = [];
  const texts = [];

  for (let y = 0; y < ROWS; y++) {
    const line = buf.getLine(buf.viewportY + y);
    if (!line) continue;
    const ty = CHROME + PAD + y * LH;

    // background runs
    let runStart = -1;
    let runBg = null;
    const flushBg = (end) => {
      if (runBg !== null && runStart >= 0) {
        rects.push(
          `<rect x="${(PAD + runStart * CW).toFixed(1)}" y="${ty}" width="${((end - runStart) * CW).toFixed(1)}" height="${LH}" fill="${runBg}"/>`
        );
      }
      runStart = -1;
      runBg = null;
    };

    // text runs grouped by style
    let spans = '';
    let cur = null;
    let run = '';
    let runX = 0;
    let runCols = 0;
    const flushText = () => {
      if (cur && run.trim().length > 0) {
        const style = [
          `fill="${cur.fg}"`,
          cur.bold ? 'font-weight="600"' : '',
          cur.italic ? 'font-style="italic"' : '',
          cur.dim ? 'opacity="0.55"' : '',
        ].filter(Boolean).join(' ');
        spans += `<tspan x="${(PAD + runX * CW).toFixed(1)}" textLength="${(runCols * CW).toFixed(1)}" lengthAdjust="spacingAndGlyphs" ${style}>${esc(run)}</tspan>`;
      }
      run = '';
      runCols = 0;
    };

    for (let x = 0; x < COLS; x++) {
      const cell = line.getCell(x);
      if (!cell) continue;
      if (cell.getWidth() === 0) continue; // wide-char continuation

      let fg = fgOf(cell);
      let bg = bgOf(cell);
      if (cell.isInverse()) [fg, bg] = [bg ?? DEFAULT_BG, fg];

      if (bg !== runBg) {
        flushBg(x);
        if (bg !== null) {
          runStart = x;
          runBg = bg;
        }
      }

      const ch = cell.getChars() || ' ';
      const style = {
        fg,
        bold: !!cell.isBold(),
        italic: !!cell.isItalic(),
        dim: !!cell.isDim(),
      };
      const same =
        cur &&
        cur.fg === style.fg &&
        cur.bold === style.bold &&
        cur.italic === style.italic &&
        cur.dim === style.dim;
      if (!same) {
        flushText();
        cur = style;
        runX = x;
      }
      run += ch;
      runCols += cell.getWidth();
    }
    flushBg(COLS);
    flushText();
    if (spans) {
      texts.push(`<text y="${(ty + LH - 4.5).toFixed(1)}">${spans}</text>`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" style="white-space: pre" width="${w}" height="${h}" font-family="SF Mono, Menlo, Consolas, 'DejaVu Sans Mono', monospace" font-size="${FONT}">
<rect width="${w}" height="${h}" rx="10" fill="${DEFAULT_BG}"/>
<circle cx="22" cy="${CHROME / 2}" r="6" fill="#ff5f57"/>
<circle cx="42" cy="${CHROME / 2}" r="6" fill="#febc2e"/>
<circle cx="62" cy="${CHROME / 2}" r="6" fill="#28c840"/>
<text x="${w / 2}" y="${CHROME / 2 + 4.5}" text-anchor="middle" fill="#7d8590" font-size="12">${esc(title)}</text>
${rects.join('\n')}
${texts.join('\n')}
</svg>`;
}

// ---------------------------------------------------------------- driver

mkdirSync(path.join(root, 'docs'), { recursive: true });

const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
const p = pty.spawn('node', ['src/index.js'], {
  name: 'xterm-256color',
  cols: COLS,
  rows: ROWS,
  cwd: root,
  env: {
    ...process.env,
    TUITIME_ROOTS: DEMO_ROOT,
    TUITIME_STATE: '/tmp/tuitime-capture-state.json',
  },
});

let plain = '';
p.onData((d) => {
  term.write(d);
  plain += d.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(re, timeout = 30000) {
  const start = Date.now();
  while (!re.test(plain)) {
    if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${re}`);
    await sleep(200);
  }
}

function shot(name, title) {
  // let the emulator drain pending writes
  return new Promise((resolve) => {
    term.write('', () => {
      writeFileSync(path.join(root, 'docs', `${name}.svg`), frameToSvg(term, title));
      console.log(`captured docs/${name}.svg`);
      resolve();
    });
  });
}

async function type(s, delay = 40) {
  for (const ch of s) {
    p.write(ch);
    await sleep(delay);
  }
}

try {
  await waitFor(/rocket-api/);
  await sleep(500);
  p.write('j'); // selection starts on cli-tools (collapsed); move to rocket-api
  await sleep(150);
  p.write('\r'); // open rocket-api -> spawns claude + shell

  // claude may show the folder-trust prompt in a fresh repo
  await sleep(4000);
  if (/trust this folder/i.test(plain)) {
    p.write('\r');
    await sleep(1500);
  }
  await waitFor(/bypass|⏵|❯|>\s/i, 30000);
  await sleep(3500);

  await type('explain this codebase and suggest improvements');
  await sleep(800);
  await shot('main', 'tuitime — Claude Code on rocket-api');

  p.write('\x0a'); // ctrl+j -> shell
  await sleep(400);
  await type('git log --oneline -3 && ls\r', 25);
  await sleep(1200);
  await shot('shell', 'tuitime — shell pane focused');

  p.write('\x08'); // ctrl+h -> tree (selection on rocket-api)
  await sleep(300);
  p.write('l'); // expand rocket-api
  await sleep(300);
  p.write('j'); // select the feat/auth worktree
  await sleep(300);
  await shot('tree', 'tuitime — project & worktree tree');

  p.write('k'); // back to rocket-api
  await sleep(200);
  p.write('n'); // new-worktree prompt
  await sleep(300);
  await type('feat/payments');
  await sleep(300);
  await shot('worktree', 'tuitime — creating a worktree');
  p.write('\x1b'); // cancel the prompt

  await sleep(300);
  p.write('\x11'); // ctrl+q
  await sleep(800);
} catch (e) {
  console.error('capture failed:', e.message);
  console.error(plain.slice(-2000));
  process.exitCode = 1;
} finally {
  try { p.kill(); } catch {}
  process.exit();
}
