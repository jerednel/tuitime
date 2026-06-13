import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import os from 'os';

// Persisted UI state: archived worktrees and expanded projects.
// Override the location with TUITIME_STATE (used by tests).
const FILE =
  process.env.TUITIME_STATE ||
  path.join(os.homedir(), '.config', 'tuitime', 'state.json');

export function loadState() {
  try {
    const s = JSON.parse(readFileSync(FILE, 'utf8'));
    return {
      archived: new Set(s.archived || []),
      expanded: new Set(s.expanded || []),
    };
  } catch {
    return { archived: new Set(), expanded: new Set() };
  }
}

export function saveState(state) {
  try {
    mkdirSync(path.dirname(FILE), { recursive: true });
    writeFileSync(
      FILE,
      JSON.stringify(
        { archived: [...state.archived], expanded: [...state.expanded] },
        null,
        2
      )
    );
  } catch {
    // Persistence is best-effort; the UI keeps working without it.
  }
}
