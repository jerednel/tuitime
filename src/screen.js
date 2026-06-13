// A cell-grid screen buffer that serializes to ANSI for full-frame repaints.

export class Screen {
  constructor(cols, rows) {
    this.resize(cols, rows);
  }

  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.chars = new Array(cols * rows).fill(' ');
    this.sgrs = new Array(cols * rows).fill('');
  }

  clear() {
    this.chars.fill(' ');
    this.sgrs.fill('');
  }

  set(x, y, ch, sgr = '') {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const i = y * this.cols + x;
    this.chars[i] = ch;
    this.sgrs[i] = sgr;
  }

  // Write a string of (assumed narrow) characters. Clips to the screen.
  text(x, y, str, sgr = '') {
    for (let i = 0; i < str.length; i++) {
      this.set(x + i, y, str[i], sgr);
    }
  }

  hline(x, y, w, ch, sgr = '') {
    for (let i = 0; i < w; i++) this.set(x + i, y, ch, sgr);
  }

  // Draw a box with single-line borders and an optional title.
  box(x, y, w, h, title = '', sgr = '') {
    this.set(x, y, '┌', sgr);
    this.set(x + w - 1, y, '┐', sgr);
    this.set(x, y + h - 1, '└', sgr);
    this.set(x + w - 1, y + h - 1, '┘', sgr);
    for (let i = 1; i < w - 1; i++) {
      this.set(x + i, y, '─', sgr);
      this.set(x + i, y + h - 1, '─', sgr);
    }
    for (let i = 1; i < h - 1; i++) {
      this.set(x, y + i, '│', sgr);
      this.set(x + w - 1, y + i, '│', sgr);
    }
    if (title) {
      const t = ` ${title} `.slice(0, Math.max(0, w - 4));
      this.text(x + 2, y, t, sgr);
    }
  }

  serialize() {
    let out = '';
    let cur = null;
    for (let y = 0; y < this.rows; y++) {
      out += `\x1b[${y + 1};1H`;
      cur = null;
      out += '\x1b[0m';
      for (let x = 0; x < this.cols; x++) {
        const i = y * this.cols + x;
        const ch = this.chars[i];
        // '' marks the continuation cell of a wide character; the wide char
        // already advanced the cursor past this column.
        if (ch === '') continue;
        const sgr = this.sgrs[i];
        if (sgr !== cur) {
          out += '\x1b[0m';
          if (sgr) out += `\x1b[${sgr}m`;
          cur = sgr;
        }
        out += ch;
      }
    }
    out += '\x1b[0m';
    return out;
  }
}

// Build an SGR parameter string from an xterm.js buffer cell.
export function sgrOfCell(cell) {
  const parts = [];
  if (cell.isBold()) parts.push('1');
  if (cell.isDim()) parts.push('2');
  if (cell.isItalic()) parts.push('3');
  if (cell.isUnderline()) parts.push('4');
  if (cell.isBlink()) parts.push('5');
  if (cell.isInverse()) parts.push('7');
  if (cell.isInvisible()) parts.push('8');
  if (cell.isStrikethrough()) parts.push('9');

  if (cell.isFgRGB()) {
    const c = cell.getFgColor();
    parts.push(`38;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`);
  } else if (cell.isFgPalette()) {
    const c = cell.getFgColor();
    if (c < 8) parts.push(String(30 + c));
    else if (c < 16) parts.push(String(90 + c - 8));
    else parts.push(`38;5;${c}`);
  }

  if (cell.isBgRGB()) {
    const c = cell.getBgColor();
    parts.push(`48;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}`);
  } else if (cell.isBgPalette()) {
    const c = cell.getBgColor();
    if (c < 8) parts.push(String(40 + c));
    else if (c < 16) parts.push(String(100 + c - 8));
    else parts.push(`48;5;${c}`);
  }

  return parts.join(';');
}

// Copy a terminal session's visible viewport into the screen grid.
export function blitTerminal(screen, term, x0, y0, w, h) {
  const buf = term.buffer.active;
  for (let y = 0; y < h; y++) {
    const line = buf.getLine(buf.viewportY + y);
    if (!line) continue;
    for (let x = 0; x < w; x++) {
      const cell = line.getCell(x);
      if (!cell) continue;
      if (cell.getWidth() === 0) {
        // Continuation of a wide character.
        screen.set(x0 + x, y0 + y, '', '');
        continue;
      }
      const ch = cell.getChars() || ' ';
      screen.set(x0 + x, y0 + y, ch, sgrOfCell(cell));
    }
  }
}
