import pty from 'node-pty';
import xterm from '@xterm/headless';

const { Terminal } = xterm;

// A live process: a PTY wired to a headless xterm.js emulator that tracks
// its full screen state so we can blit the viewport anywhere on our screen.
export class TermSession {
  constructor({ cmd, args = [], cwd, cols, rows, env = {}, onDirty, onExit }) {
    this.cmd = cmd;
    this.exited = null;
    this.onDirty = onDirty;

    this.term = new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: 5000,
    });

    this.pty = pty.spawn(cmd, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: { ...process.env, COLORTERM: 'truecolor', ...env },
    });

    this.pty.onData((d) => {
      this.term.write(d);
      this.onDirty?.();
    });

    // Responses the emulator generates to queries from the app
    // (DA, DSR, cursor position reports, ...) must flow back into the PTY.
    this.term.onData((d) => {
      if (this.exited === null) this.pty.write(d);
    });

    this.pty.onExit(({ exitCode }) => {
      this.exited = exitCode;
      this.term.write(`\r\n\x1b[2m[process exited (${exitCode}) — press enter to restart]\x1b[0m`);
      this.onDirty?.();
      onExit?.(exitCode);
    });
  }

  write(data) {
    if (this.exited === null) this.pty.write(data);
  }

  resize(cols, rows) {
    if (cols < 2 || rows < 2) return;
    try {
      this.term.resize(cols, rows);
      if (this.exited === null) this.pty.resize(cols, rows);
    } catch {
      // Ignore resize races around process exit.
    }
  }

  // Whether the inner app turned on mouse reporting (private API, best effort).
  mouseActive() {
    const core = this.term._core;
    const cms = core?._coreMouseService ?? core?.coreMouseService;
    return Boolean(cms?.areMouseEventsActive);
  }

  cursorHidden() {
    const core = this.term._core;
    return Boolean(core?._coreService?.isCursorHidden ?? core?.coreService?.isCursorHidden);
  }

  dispose() {
    try {
      if (this.exited === null) this.pty.kill();
    } catch {}
    try {
      this.term.dispose();
    } catch {}
  }
}
