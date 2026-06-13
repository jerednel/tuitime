// Drives the TUI through a real PTY: opens a project, types into the embedded
// "claude" pane (stubbed with bash), switches panes, and quits.
import pty from 'node-pty';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const p = pty.spawn('node', ['src/index.js'], {
  name: 'xterm-256color',
  cols: 140,
  rows: 40,
  cwd: root,
  env: {
    ...process.env,
    TUITIME_CLAUDE_CMD: 'bash',
    TUITIME_SHELL: 'bash',
    TUITIME_STATE: '/tmp/tuitime-smoke-state.json',
  },
});

let out = '';
p.onData((d) => (out += d));

const steps = [
  [600, '\r'], // open first project (spawns "claude" stub + shell)
  [2200, 'echo MAIN_PANE_OK\r'], // type into main pane (bash stub)
  [3200, '\x0a'], // ctrl+j -> down to shell
  [3600, 'echo SHELL_PANE_OK\r'],
  [4600, '\x0b'], // ctrl+k -> up to main
  [4800, '\x08'], // ctrl+h -> tree
  [5000, '\x11'], // ctrl+q -> quit
];
for (const [t, keys] of steps) setTimeout(() => p.write(keys), t);

const timeout = setTimeout(() => {
  console.error('FAIL: tuitime did not exit (hung?)');
  p.kill();
  process.exit(1);
}, 10000);

p.onExit(({ exitCode }) => {
  clearTimeout(timeout);
  // SGR runs split rendered text mid-string; strip escapes before matching.
  const plain = out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  const checks = [
    ['draws project tree', plain.includes('Projects')],
    ['draws claude pane title', plain.includes('Claude ·')],
    ['draws shell pane title', plain.includes('Shell ·')],
    ['main pane echoed', plain.includes('MAIN_PANE_OK')],
    ['shell pane echoed', plain.includes('SHELL_PANE_OK')],
    ['clean exit', exitCode === 0],
  ];
  let ok = true;
  for (const [name, pass] of checks) {
    console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`);
    if (!pass) ok = false;
  }
  process.exit(ok ? 0 : 1);
});
