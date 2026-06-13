#!/usr/bin/env node
// tuitime — a Claude Code harness TUI.
//
//   ┌ Projects ─┐┌ Claude · <project> ──────────────┐
//   │ ▸ repo [2]││                                  │
//   │ ▾ repo2   ││        claude code instance      │
//   │   └ wt    ││                                  │
//   │           │└──────────────────────────────────┘
//   │           │┌ Shell · <project> ───────────────┐
//   │           ││ $                                │
//   └───────────┘└──────────────────────────────────┘
//    ctrl+h left · ctrl+l right · ctrl+j down · ctrl+k up · ctrl+q quit

import path from 'path';
import { Screen, blitTerminal } from './screen.js';
import { TermSession } from './session.js';
import { discoverProjects, flattenProjects, createWorktree } from './projects.js';
import { loadState, saveState } from './state.js';

const CLAUDE_CMD = process.env.TUITIME_CLAUDE_CMD || 'claude';
const SHELL_CMD = process.env.TUITIME_SHELL || process.env.SHELL || '/bin/zsh';

const stdout = process.stdout;
const stdin = process.stdin;

// ---------------------------------------------------------------- state

const state = loadState(); // { archived: Set, expanded: Set }
let showArchived = false;

let projects = discoverProjects();
let rows = [];
let selIndex = 0;
let treeScroll = 0;

let focus = 'tree'; // 'tree' | 'main' | 'shell'
let lastRight = 'main'; // pane ctrl+l returns to
let activePath = null; // project shown in main/shell panes
let activeProjPath = null; // main repo of activePath (for tree highlight)

const sessions = new Map(); // path -> { claude, shell }

// One-line modal for text entry (worktree branch names).
let input = { active: false, prompt: '', value: '', onSubmit: null };
let promptCursor = null;

let flashMsg = '';
let flashTimer = null;

const screen = new Screen(stdout.columns || 80, stdout.rows || 24);
let layout = null;

// ---------------------------------------------------------------- tree data

function rebuildRows(selectPath) {
  rows = flattenProjects(projects, {
    expanded: state.expanded,
    archived: state.archived,
    showArchived,
  });
  if (selectPath) {
    const i = rows.findIndex((r) => r.path === selectPath);
    if (i >= 0) selIndex = i;
  }
  selIndex = Math.min(selIndex, Math.max(0, rows.length - 1));
  markDirty();
}

function projectOf(p) {
  for (const pr of projects) {
    if (pr.path === p) return pr.path;
    if (pr.worktrees.some((w) => w.path === p)) return pr.path;
  }
  return null;
}

function flash(msg) {
  flashMsg = msg;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flashMsg = '';
    markDirty();
  }, 4000);
  markDirty();
}

// ---------------------------------------------------------------- layout

function computeLayout() {
  const cols = stdout.columns || 80;
  const rowsN = stdout.rows || 24;
  const usable = rowsN - 1; // last row is the status bar

  const treeW = Math.min(36, Math.max(22, Math.floor(cols * 0.22)));
  const rightW = cols - treeW;
  const mainH = Math.max(8, Math.round(usable * 0.72));
  const shellH = usable - mainH;

  layout = {
    cols,
    rows: rowsN,
    tooSmall: cols < 60 || rowsN < 16,
    tree: { x: 0, y: 0, w: treeW, h: usable },
    main: { x: treeW, y: 0, w: rightW, h: mainH },
    shell: { x: treeW, y: mainH, w: rightW, h: shellH },
  };
  for (const k of ['tree', 'main', 'shell']) {
    const r = layout[k];
    r.ix = r.x + 1;
    r.iy = r.y + 1;
    r.iw = r.w - 2;
    r.ih = r.h - 2;
  }
}

function resizeActiveSessions() {
  if (!activePath) return;
  const s = sessions.get(activePath);
  if (!s) return;
  s.claude?.resize(layout.main.iw, layout.main.ih);
  s.shell?.resize(layout.shell.iw, layout.shell.ih);
}

// ---------------------------------------------------------------- sessions

function ensureSessions(p) {
  let s = sessions.get(p);
  if (!s) {
    s = { claude: null, shell: null };
    sessions.set(p, s);
  }
  if (!s.claude) {
    s.claude = new TermSession({
      cmd: CLAUDE_CMD,
      cwd: p,
      cols: layout.main.iw,
      rows: layout.main.ih,
      onDirty: markDirty,
    });
  }
  if (!s.shell) {
    s.shell = new TermSession({
      cmd: SHELL_CMD,
      cwd: p,
      cols: layout.shell.iw,
      rows: layout.shell.ih,
      onDirty: markDirty,
    });
  }
  return s;
}

function openProject(p) {
  activePath = p;
  activeProjPath = projectOf(p);
  ensureSessions(p);
  resizeActiveSessions();
  setFocus('main');
}

function activeSession(pane) {
  if (!activePath) return null;
  const s = sessions.get(activePath);
  if (!s) return null;
  return pane === 'main' ? s.claude : s.shell;
}

function respawn(pane) {
  const s = sessions.get(activePath);
  if (!s) return;
  const key = pane === 'main' ? 'claude' : 'shell';
  s[key]?.dispose();
  s[key] = null;
  ensureSessions(activePath);
  markDirty();
}

// ---------------------------------------------------------------- focus

function setFocus(f) {
  focus = f;
  if (f === 'main' || f === 'shell') lastRight = f;
  markDirty();
}

// ---------------------------------------------------------------- commands

function toggleExpand(want) {
  const row = rows[selIndex];
  if (!row) return;
  if (row.kind === 'wt') {
    // Collapsing from a worktree folds its parent and selects it.
    if (want === false) {
      state.expanded.delete(row.projPath);
      saveState(state);
      rebuildRows(row.projPath);
    }
    return;
  }
  if (row.visCount === 0) return;
  const has = state.expanded.has(row.path);
  const next = want === undefined ? !has : want;
  if (next) state.expanded.add(row.path);
  else state.expanded.delete(row.path);
  saveState(state);
  rebuildRows(row.path);
}

function newWorktree() {
  const row = rows[selIndex];
  if (!row) return;
  const projPath = row.kind === 'project' ? row.path : row.projPath;
  openPrompt(`new worktree branch · ${path.basename(projPath)}`, (branch) => {
    branch = branch.trim();
    if (!branch) return;
    try {
      const dest = createWorktree(projPath, branch);
      projects = discoverProjects();
      state.expanded.add(projPath);
      saveState(state);
      rebuildRows(dest);
      openProject(dest);
      flash(`worktree ${branch} created`);
    } catch (e) {
      const err = (e.stderr || e.message || '').toString().trim().split('\n').pop();
      flash(`worktree failed: ${err}`);
    }
  });
}

function toggleArchive() {
  const row = rows[selIndex];
  if (!row || row.kind !== 'wt') {
    flash('archive: select a worktree');
    return;
  }
  if (state.archived.has(row.path)) {
    state.archived.delete(row.path);
    flash(`unarchived ${row.label}`);
  } else {
    state.archived.add(row.path);
    flash(`archived ${row.label} (A to view)`);
  }
  saveState(state);
  rebuildRows();
}

function refreshProjects() {
  projects = discoverProjects();
  rebuildRows();
}

// ---------------------------------------------------------------- prompt

function openPrompt(promptText, onSubmit) {
  input = { active: true, prompt: promptText, value: '', onSubmit };
  markDirty();
}

function closePrompt() {
  input = { active: false, prompt: '', value: '', onSubmit: null };
  markDirty();
}

function promptKeys(buf) {
  const s = buf.toString('utf8');
  if (s === '\x1b') return closePrompt();
  if (s[0] === '\x1b') return; // arrows etc.
  // Process per character so pasted input with a trailing newline submits.
  for (const ch of s) {
    if (ch === '\r' || ch === '\n') {
      const { value, onSubmit } = input;
      closePrompt();
      onSubmit?.(value);
      return;
    }
    if (ch === '\x7f' || ch === '\b') {
      input.value = input.value.slice(0, -1);
    } else if (ch === '\x15') {
      input.value = '';
    } else if (ch >= ' ') {
      input.value += ch;
    }
  }
  markDirty();
}

// ---------------------------------------------------------------- render

let renderQueued = false;
let lastRender = 0;

function markDirty() {
  if (renderQueued) return;
  renderQueued = true;
  const since = Date.now() - lastRender;
  setTimeout(() => {
    renderQueued = false;
    lastRender = Date.now();
    render();
  }, since > 33 ? 0 : 33 - since);
}

const FOCUS_SGR = '1;36';
const BLUR_SGR = '2';

function paneTitle(pane) {
  const name = activePath ? path.basename(activePath) : '—';
  if (pane === 'main') return `Claude · ${name}`;
  return `Shell · ${name}`;
}

function drawTree() {
  const r = layout.tree;
  const visible = r.ih;
  if (selIndex < treeScroll) treeScroll = selIndex;
  if (selIndex >= treeScroll + visible) treeScroll = selIndex - visible + 1;

  for (let i = 0; i < visible; i++) {
    const idx = treeScroll + i;
    if (idx >= rows.length) break;
    const row = rows[idx];
    const selected = idx === selIndex;
    const sess = sessions.get(row.path);
    const running = sess?.claude && sess.claude.exited === null;
    const active =
      row.path === activePath ||
      (row.kind === 'project' && !row.expanded && row.path === activeProjPath);

    let base = selected
      ? focus === 'tree'
        ? '7;36'
        : '7'
      : active
        ? '36'
        : row.archived
          ? '2'
          : '';

    let label;
    if (row.kind === 'project') {
      const marker = row.visCount > 0 ? (row.expanded ? '▾ ' : '▸ ') : '  ';
      label = marker + row.label;
      if (!row.expanded && row.visCount > 0) label += ` [${row.visCount}]`;
    } else {
      label = '  └ ' + row.label;
    }
    label = label.slice(0, r.iw - 2);

    screen.text(r.ix, r.iy + i, ' '.repeat(r.iw), base);
    screen.text(r.ix, r.iy + i, label, base);
    if (running) screen.text(r.ix + r.iw - 2, r.iy + i, '●', selected ? base : '32');
  }

  if (rows.length === 0) {
    screen.text(r.ix + 1, r.iy + 1, 'no git repos found', '2');
    screen.text(r.ix + 1, r.iy + 2, 'set TUITIME_ROOTS', '2');
  }
}

function drawStatus() {
  const y = layout.rows - 1;
  const name = activePath ? ` ${path.basename(activePath)} ` : '';
  let left;
  if (flashMsg) {
    left = ` ${flashMsg} `;
  } else if (focus === 'tree') {
    left =
      ' jk move · enter open · ←→ fold · n new worktree · a archive · A archived · r scan · ^q quit ';
  } else {
    left = ' ^h tree  ^l chat  ^j down  ^k up  ^q quit ';
  }
  screen.hline(0, y, layout.cols, ' ', '7');
  screen.text(0, y, left.slice(0, layout.cols), flashMsg ? '7;33' : '7');
  if (name) screen.text(Math.max(0, layout.cols - name.length), y, name, '7;1');
}

function drawPrompt() {
  const w = Math.min(64, layout.cols - 8);
  const x = Math.floor((layout.cols - w) / 2);
  const y = Math.floor(layout.rows / 2) - 1;
  for (let i = 0; i < 3; i++) screen.text(x, y + i, ' '.repeat(w), '');
  screen.box(x, y, w, 3, input.prompt, '1;33');
  screen.text(x + w - 14, y + 2, ' enter · esc ', '2');
  const val = input.value.slice(-(w - 4));
  screen.text(x + 2, y + 1, val, '');
  promptCursor = { x: x + 2 + val.length, y: y + 1 };
}

function render() {
  if (screen.cols !== layout.cols || screen.rows !== layout.rows) {
    screen.resize(layout.cols, layout.rows);
  }
  screen.clear();

  if (layout.tooSmall) {
    screen.text(1, 1, 'terminal too small (need ≥ 60x16)', '1;31');
    stdout.write('\x1b[?2026h\x1b[2J' + screen.serialize() + '\x1b[?25l\x1b[?2026l');
    return;
  }

  screen.box(layout.tree.x, layout.tree.y, layout.tree.w, layout.tree.h, 'Projects',
    focus === 'tree' ? FOCUS_SGR : BLUR_SGR);
  screen.box(layout.main.x, layout.main.y, layout.main.w, layout.main.h, paneTitle('main'),
    focus === 'main' ? FOCUS_SGR : BLUR_SGR);
  screen.box(layout.shell.x, layout.shell.y, layout.shell.w, layout.shell.h, paneTitle('shell'),
    focus === 'shell' ? FOCUS_SGR : BLUR_SGR);

  drawTree();

  const claude = activeSession('main');
  const shell = activeSession('shell');
  if (claude) {
    blitTerminal(screen, claude.term, layout.main.ix, layout.main.iy, layout.main.iw, layout.main.ih);
  } else {
    screen.text(layout.main.ix + 2, layout.main.iy + 1, 'Select a project and press enter to start Claude Code', '2');
  }
  if (shell) {
    blitTerminal(screen, shell.term, layout.shell.ix, layout.shell.iy, layout.shell.iw, layout.shell.ih);
  }

  drawStatus();
  if (input.active) drawPrompt();

  let out = '\x1b[?2026h' + screen.serialize();

  // Place the real cursor: in the prompt modal, else in the focused pane.
  let cursorShown = false;
  if (input.active && promptCursor) {
    out += `\x1b[${promptCursor.y + 1};${promptCursor.x + 1}H\x1b[?25h`;
    cursorShown = true;
  } else {
    const sess = focus === 'main' ? claude : focus === 'shell' ? shell : null;
    const rect = focus === 'main' ? layout.main : layout.shell;
    if (sess && sess.exited === null && !sess.cursorHidden()) {
      const buf = sess.term.buffer.active;
      if (buf.viewportY === buf.baseY) {
        const cx = rect.ix + buf.cursorX;
        const cy = rect.iy + buf.cursorY;
        if (cx < rect.ix + rect.iw && cy < rect.iy + rect.ih) {
          out += `\x1b[${cy + 1};${cx + 1}H\x1b[?25h`;
          cursorShown = true;
        }
      }
    }
  }
  if (!cursorShown) out += '\x1b[?25l';

  out += '\x1b[?2026l';
  stdout.write(out);
}

// ---------------------------------------------------------------- input

const KEY = { CTRL_H: 0x08, CTRL_J: 0x0a, CTRL_K: 0x0b, CTRL_L: 0x0c, CTRL_Q: 0x11 };

function onInput(buf) {
  if (buf.length === 1 && buf[0] === KEY.CTRL_Q) return quit();
  if (input.active) return promptKeys(buf);

  // Navigation keys are only intercepted as standalone keystrokes so that
  // pasted text containing these bytes still reaches the focused pane.
  if (buf.length === 1) {
    const b = buf[0];
    if (b === KEY.CTRL_H) return setFocus('tree');
    if (b === KEY.CTRL_L) {
      if (focus === 'tree' && !activePath && rows[selIndex]) openProject(rows[selIndex].path);
      return setFocus(lastRight);
    }
    if (b === KEY.CTRL_J) {
      if (focus === 'main' && activeSession('shell')) setFocus('shell');
      return;
    }
    if (b === KEY.CTRL_K) {
      if (focus === 'shell') setFocus('main');
      return;
    }
  }

  const s = buf.toString('utf8');
  if (s.includes('\x1b[<')) return handleMouse(s);

  if (focus === 'tree') return treeKeys(s);

  const sess = activeSession(focus);
  if (!sess) return;
  if (sess.exited !== null) {
    if (s === '\r') respawn(focus);
    return;
  }
  sess.write(s);
}

function treeKeys(s) {
  if (s === 'q') return quit();
  if (s === 'j' || s === '\x1b[B') return moveSel(1);
  if (s === 'k' || s === '\x1b[A') return moveSel(-1);
  if (s === 'g') return setSel(0);
  if (s === 'G') return setSel(rows.length - 1);
  if (s === 'l' || s === '\x1b[C') return toggleExpand(true);
  if (s === 'h' || s === '\x1b[D') return toggleExpand(false);
  if (s === ' ') return toggleExpand();
  if (s === 'n') return newWorktree();
  if (s === 'a') return toggleArchive();
  if (s === 'A') {
    showArchived = !showArchived;
    rebuildRows();
    return flash(showArchived ? 'showing archived worktrees' : 'hiding archived worktrees');
  }
  if (s === 'r') return refreshProjects();
  if (s === '\r' && rows[selIndex]) return openProject(rows[selIndex].path);
}

function moveSel(d) {
  setSel(Math.min(Math.max(selIndex + d, 0), Math.max(0, rows.length - 1)));
}

function setSel(i) {
  selIndex = i;
  markDirty();
}

function hitPane(x, y) {
  for (const k of ['tree', 'main', 'shell']) {
    const r = layout[k];
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return k;
  }
  return null;
}

function handleMouse(s) {
  if (input.active) return;
  const re = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
  let m;
  while ((m = re.exec(s))) {
    const btn = Number(m[1]);
    const mx = Number(m[2]) - 1; // 0-based screen coords
    const my = Number(m[3]) - 1;
    const press = m[4] === 'M';
    const pane = hitPane(mx, my);
    if (!pane) continue;

    const wheel = btn === 64 || btn === 65;

    if (pane === 'tree') {
      if (wheel) {
        moveSel(btn === 64 ? -1 : 1);
      } else if (press && btn === 0) {
        const idx = treeScroll + (my - layout.tree.iy);
        if (idx >= 0 && idx < rows.length) {
          const row = rows[idx];
          const onMarker = row.kind === 'project' && mx <= layout.tree.ix + 1;
          if (onMarker && row.visCount > 0) {
            setSel(idx);
            toggleExpand();
          } else if (idx === selIndex) {
            openProject(row.path);
          } else {
            setSel(idx);
          }
        }
        setFocus('tree');
      }
      continue;
    }

    const sess = activeSession(pane);
    if (press && btn === 0 && !wheel) setFocus(pane);
    if (!sess || sess.exited !== null) continue;

    const r = layout[pane];
    const px = mx - r.ix + 1;
    const py = my - r.iy + 1;
    if (px < 1 || py < 1 || px > r.iw || py > r.ih) continue;

    if (sess.mouseActive()) {
      sess.write(`\x1b[<${btn};${px};${py}${press ? 'M' : 'm'}`);
    } else if (wheel && sess.term.buffer.active.type === 'alternate') {
      // Apps without mouse support in alt-screen: translate wheel to arrows.
      sess.write((btn === 64 ? '\x1b[A' : '\x1b[B').repeat(3));
    }
  }
}

// ---------------------------------------------------------------- lifecycle

function enterScreen() {
  stdout.write('\x1b[?1049h\x1b[2J\x1b[?25l\x1b[?1002h\x1b[?1006h');
}

function restoreScreen() {
  stdout.write('\x1b[?2026l\x1b[?1002l\x1b[?1006l\x1b[0m\x1b[?25h\x1b[?1049l');
}

function quit() {
  for (const s of sessions.values()) {
    s.claude?.dispose();
    s.shell?.dispose();
  }
  restoreScreen();
  process.exit(0);
}

function main() {
  if (!stdout.isTTY || !stdin.isTTY) {
    console.error('tuitime must be run in a terminal');
    process.exit(1);
  }
  computeLayout();
  rebuildRows();
  enterScreen();

  stdin.setRawMode(true);
  stdin.resume();
  stdin.on('data', onInput);

  stdout.on('resize', () => {
    computeLayout();
    resizeActiveSessions();
    markDirty();
  });

  process.on('SIGTERM', quit);
  process.on('uncaughtException', (err) => {
    restoreScreen();
    console.error(err);
    process.exit(1);
  });

  markDirty();
}

main();
