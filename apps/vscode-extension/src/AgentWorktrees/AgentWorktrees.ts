import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

/** Promise version of execFile, used to run git without a shell. */
const execFileAsync = promisify(execFile);
/** Limits for every git call: up to 64 MB of output and two minutes. */
const GIT_OPTIONS = { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 };
/** The most untracked files copied into a new worktree. */
const MAX_UNTRACKED_FILES = 2_000;
/** A worktree left behind by a crash, or kept for a conflict, is cleared after this long. */
const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
// The baseline commit is internal to a throwaway checkout, so it must never
// depend on the user's identity, hooks, or signing setup.
const BASELINE_COMMIT = ['-c', 'user.name=Vectra', '-c', 'user.email=vectra@localhost', '-c', 'commit.gpgsign=false',
  'commit', '-q', '--no-verify', '-m', 'Vectra agent baseline'];

/** A subagent's private checkout of the repository. */
export interface AgentWorktree {
  /** Where the agent's tools resolve paths: the workspace folder's twin inside the checkout. */
  root: string;
  /** The checkout itself, which is what git registers and removes. */
  dir: string;
  /** Commit holding the workspace exactly as the agent first saw it. */
  base: string;
}

/** One file a subagent changed in its worktree. */
export interface WorktreeChange {
  /** Workspace-relative path with forward slashes. */
  path: string;
  deleted: boolean;
  /** The agent's version; undefined for a deletion or a binary file. */
  content?: string;
  /** The version the agent started from ('' for a new file); undefined when binary. */
  baseContent?: string;
}

/**
 * One git worktree per subagent, so parallel agents never write over each
 * other or over the user's files. Pure git and filesystem work: turning the
 * result into review proposals is the caller's job.
 */
export class AgentWorktrees {
  /** Each agent's worktree, stored as a promise because creating one takes time. */
  private readonly trees = new Map<string, Promise<AgentWorktree | undefined>>();
  // Snapshots share the repository index, so they are taken one at a time.
  private queue: Promise<unknown> = Promise.resolve();

  /** By default worktrees live in a "vectra-worktrees" folder inside the system temp folder. */
  constructor(private readonly parent = path.join(os.tmpdir(), 'vectra-worktrees')) {}

  /**
   * The agent's worktree, made on first use when `create` is set. Resolves to
   * undefined when there is none, including when `folder` is not in a git
   * repository with at least one commit.
   */
  get(agentId: string, folder: string, create: boolean): Promise<AgentWorktree | undefined> {
    let tree = this.trees.get(agentId);
    if (!tree && create) {
      tree = this.queue.then(() => this.create(agentId, folder)).catch(() => undefined);
      this.queue = tree;
      this.trees.set(agentId, tree);
    }
    return tree ?? Promise.resolve(undefined);
  }

  /** Makes a worktree matching the workspace on disk, including uncommitted and untracked files. */
  private async create(agentId: string, folder: string): Promise<AgentWorktree> {
    const prefix = (await git(folder, 'rev-parse', '--show-prefix')).trim();
    // `stash create` records uncommitted work as a commit without touching the
    // working tree or the stash list, so the agent starts from what is on disk.
    const snapshot = (await git(folder, 'stash', 'create')).trim() || 'HEAD';
    const dir = path.join(this.parent, `${Date.now().toString(36)}-${agentId.replace(/[^a-z0-9]/gi, '').slice(-8)}`);
    await fs.mkdir(this.parent, { recursive: true });
    await this.sweep(folder);
    await git(folder, 'worktree', 'add', '--detach', dir, snapshot);
    const root = path.join(dir, prefix);
    // Untracked files are part of the project the user sees, so they come along.
    const untracked = (await git(folder, 'ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean);
    for (const file of untracked.slice(0, MAX_UNTRACKED_FILES)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.copyFile(path.join(folder, file), path.join(root, file)).catch(() => undefined);
    }
    if (untracked.length) {
      await git(dir, 'add', '-A');
      await git(dir, ...BASELINE_COMMIT).catch(() => undefined);
    }
    return { root, dir, base: (await git(dir, 'rev-parse', 'HEAD')).trim() };
  }

  /** Deletes old leftover worktrees so they cannot pile up in the temp folder. */
  private async sweep(folder: string): Promise<void> {
    for (const name of await fs.readdir(this.parent).catch(() => [] as string[])) {
      const dir = path.join(this.parent, name);
      const age = Date.now() - (await fs.stat(dir).then((info) => info.mtimeMs, () => Date.now()));
      if (age > STALE_AFTER_MS) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await git(folder, 'worktree', 'prune').catch(() => undefined);
  }

  /** What the agent changed in its worktree since the snapshot it started from. */
  async changes(tree: AgentWorktree): Promise<WorktreeChange[]> {
    await git(tree.root, 'add', '-A', '.');
    // --relative limits the listing to the workspace folder and makes paths relative to it.
    const listing = (await git(tree.root, 'diff', '--cached', '--name-status', '--no-renames', '--relative', '-z', tree.base)).split('\0');
    const changes: WorktreeChange[] = [];
    for (let index = 0; index + 1 < listing.length; index += 2) {
      const status = listing[index];
      const file = listing[index + 1];
      const deleted = status === 'D';
      const content = deleted ? undefined : textOf(await fs.readFile(path.join(tree.root, file)));
      const baseContent = status === 'A' ? '' : textOf(await gitBytes(tree.root, 'show', `${tree.base}:./${file}`));
      changes.push({ path: file, deleted, content, baseContent });
    }
    return changes;
  }

  /** Three-way text merge. Undefined when both sides changed the same lines. */
  async merge(current: string, base: string, theirs: string): Promise<string | undefined> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vectra-merge-'));
    try {
      const files = [path.join(dir, 'current'), path.join(dir, 'base'), path.join(dir, 'theirs')];
      await Promise.all([current, base, theirs].map((value, index) => fs.writeFile(files[index], value)));
      // git exits with the number of conflicts, so only a clean merge resolves.
      return (await execFileAsync('git', ['merge-file', '-p', ...files], GIT_OPTIONS)).stdout;
    } catch {
      return undefined;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  /** Removes the agent's worktree. A kept one stays on disk for the user to inspect. */
  async release(agentId: string, folder: string, keep = false): Promise<void> {
    const tree = await this.trees.get(agentId);
    this.trees.delete(agentId);
    if (!tree || keep) return;
    await git(folder, 'worktree', 'remove', '--force', tree.dir).catch(() => fs.rm(tree.dir, { recursive: true, force: true }));
    await git(folder, 'worktree', 'prune').catch(() => undefined);
  }

  /** Removes every worktree still open, for a run that ended before its agents finished. */
  async releaseAll(folder: string): Promise<void> {
    for (const agentId of [...this.trees.keys()]) await this.release(agentId, folder);
  }
}

/** Runs git in a folder and returns its text output. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { ...GIT_OPTIONS, cwd })).stdout;
}

/** Runs git in a folder and returns its output as raw bytes, for files that may be binary. */
async function gitBytes(cwd: string, ...args: string[]): Promise<Buffer> {
  return (await execFileAsync('git', args, { ...GIT_OPTIONS, cwd, encoding: 'buffer' })).stdout;
}

/** Text of a file, or undefined when it is binary and so cannot be reviewed as a text proposal. */
function textOf(bytes: Buffer): string | undefined {
  return bytes.includes(0) ? undefined : bytes.toString('utf8');
}
