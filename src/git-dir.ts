/** Git directory helpers that also work for linked worktrees, where `.git` is a file. */
import * as fs from 'fs';
import * as path from 'path';

/** The git dir of the worktree rooted at `root` (no upward search), or null. */
export function resolveDotGit(root: string): string | null {
    const dotGit = path.join(root, '.git');
    try {
        if (fs.statSync(dotGit).isDirectory()) { return dotGit; }
        const match = fs.readFileSync(dotGit, 'utf8').trim().match(/^gitdir:\s*(.+)$/);
        const resolved = match ? path.resolve(root, match[1]) : null;
        return resolved && fs.existsSync(resolved) ? resolved : null;
    } catch {
        return null;
    }
}

/** The directory shared by all worktrees of the repository that `gitDir` belongs to. */
export function commonDirOf(gitDir: string): string {
    try {
        return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    } catch {
        return path.resolve(gitDir);
    }
}

/** The worktree root of `gitDir`, or null when it cannot be told from the layout (e.g. submodules). */
export function worktreeOf(gitDir: string): string | null {
    if (path.basename(gitDir) === '.git') { return path.dirname(gitDir); }
    try {
        return path.dirname(path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim()));
    } catch {
        return null;
    }
}

/** Comparable form of a path: symlinks resolved, case-folded on Windows. */
export function canonicalPath(p: string): string {
    let real = path.resolve(p);
    try { real = fs.realpathSync.native(real); } catch { /* keep the unresolved path */ }
    return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function isInside(child: string, parent: string): boolean {
    const rel = path.relative(canonicalPath(parent), canonicalPath(child));
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
