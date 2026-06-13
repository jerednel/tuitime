import { readdirSync, existsSync, realpathSync } from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import os from 'os';

// Roots to scan for git repos. Override with TUITIME_ROOTS=/a:/b
export function projectRoots() {
  const env = process.env.TUITIME_ROOTS;
  if (env) return env.split(':').filter(Boolean);
  return [path.join(os.homedir(), 'git')];
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// Discover repos under the roots, plus each repo's linked worktrees.
export function discoverProjects() {
  const projects = [];
  for (const root of projectRoots()) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const dir = path.join(root, e.name);
      if (!existsSync(path.join(dir, '.git'))) continue;

      const proj = { name: e.name, path: dir, worktrees: [] };
      try {
        const out = execFileSync('git', ['-C', dir, 'worktree', 'list', '--porcelain'], {
          encoding: 'utf8',
          timeout: 4000,
        });
        const main = safeRealpath(dir);
        const wts = [];
        let wt = null;
        for (const line of out.split('\n')) {
          if (line.startsWith('worktree ')) {
            if (wt) wts.push(wt);
            wt = { path: line.slice(9), branch: '' };
          } else if (line.startsWith('branch ') && wt) {
            wt.branch = line.slice(7).replace(/^refs\/heads\//, '');
          }
        }
        if (wt) wts.push(wt);
        // The first listed worktree is the primary one. If this dir is a
        // linked worktree, skip it — it shows up nested under its main repo.
        if (wts.length > 0 && safeRealpath(wts[0].path) !== main) continue;
        proj.worktrees = wts
          .filter((w) => safeRealpath(w.path) !== main)
          .map((w) => ({
            name: w.branch || path.basename(w.path),
            path: w.path,
          }));
      } catch {
        // Not a usable repo or git timed out; show it without worktrees.
      }
      projects.push(proj);
    }
  }

  // A linked worktree can also live under a scanned root and show up as its
  // own top-level entry; drop those duplicates.
  const wtPaths = new Set(
    projects.flatMap((p) => p.worktrees.map((w) => safeRealpath(w.path)))
  );
  return projects.filter((p) => !wtPaths.has(safeRealpath(p.path)));
}

// Flatten to displayable rows, honoring fold state and archived worktrees.
// Project rows: { kind:'project', label, path, depth:0, wtCount, visCount, expanded }
// Worktree rows: { kind:'wt', label, path, projPath, depth:1, archived }
export function flattenProjects(projects, opts = {}) {
  const { expanded, archived, showArchived = false } = opts;
  const rows = [];
  for (const p of projects) {
    const visible = p.worktrees.filter(
      (w) => showArchived || !archived?.has(w.path)
    );
    const isExpanded = Boolean(expanded?.has(p.path)) && visible.length > 0;
    rows.push({
      kind: 'project',
      label: p.name,
      path: p.path,
      depth: 0,
      wtCount: p.worktrees.length,
      visCount: visible.length,
      expanded: isExpanded,
    });
    if (isExpanded) {
      for (const w of visible) {
        rows.push({
          kind: 'wt',
          label: w.name,
          path: w.path,
          projPath: p.path,
          depth: 1,
          archived: Boolean(archived?.has(w.path)),
        });
      }
    }
  }
  return rows;
}

// Create a worktree as a sibling dir of the repo: <repo>--<sanitized-branch>.
// Tries a new branch first, then falls back to checking out an existing one.
export function createWorktree(repoPath, branch) {
  const sane = branch.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!sane) throw new Error('invalid branch name');
  const dest = path.join(
    path.dirname(repoPath),
    `${path.basename(repoPath)}--${sane}`
  );
  const opts = { encoding: 'utf8', timeout: 15000, stdio: 'pipe' };
  try {
    execFileSync('git', ['-C', repoPath, 'worktree', 'add', '-b', branch, dest], opts);
  } catch {
    execFileSync('git', ['-C', repoPath, 'worktree', 'add', dest, branch], opts);
  }
  // Canonicalize so the result matches paths reported by `git worktree list`
  // (e.g. /tmp vs /private/tmp on macOS).
  return safeRealpath(dest);
}
