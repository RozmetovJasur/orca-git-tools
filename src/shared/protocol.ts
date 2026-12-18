// The panel/editor <-> worker contract. Both sides import these types.

/** What is checked out: no branch when HEAD is detached, no hash before the first commit. */
export interface Head {
  branch: string | null
  hash: string | null
}

export interface RepoInfo {
  root: string
  name: string
  /** Path from the workspace folder (`mobile/ios`); '' when the repository is the workspace folder or contains it. */
  rel: string
  workspaceId: string | null
  head: Head
  /** A sequencer operation left in progress (by a terminal, say); rewrites are refused while set. */
  operation: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | null
}

/** A local workspace the focused context could be, when several share its name and branch. */
export interface WorkspaceChoice {
  id: string
  name: string
  path: string
  branch: string
}

/** A repository inside the workspace that is left alone, with the reason to show. */
export interface SkippedRepo {
  rel: string
  reason: string
}

/** Every repository of a workspace: the one it is in, then those in its folders, sorted by `rel`. */
export type ReposResult =
  | { ok: true; workspace: { id: string; name: string; path: string }; repos: RepoInfo[]; truncated: boolean; skipped: SkippedRepo[]; notes?: string[] }
  | { ok: false; reason: string; choices?: WorkspaceChoice[] }

export interface BranchRef {
  /** Short name: `main`, `origin/main`, `v1.0`. */
  name: string
  /** Full ref name: `refs/heads/main`. */
  full: string
  hash: string
  upstream?: string
}

/** Where the current branch stands against its upstream. */
export interface BranchStatus {
  /** Short upstream name (origin/main), or null when the branch tracks nothing. */
  upstream: string | null
  /** Commits to push. */
  ahead: number
  /** Commits to pull. */
  behind: number
}

export interface RefsResult {
  head: Head
  status: BranchStatus
  operation: RepoInfo['operation']
  locals: BranchRef[]
  remotes: BranchRef[]
  tags: BranchRef[]
  /** Remote branches and tags left out because there are too many. */
  moreRefs?: number
  users: string[]
  me: string | null
}

export interface CommitRow {
  hash: string
  parents: string[]
  author: string
  email: string
  authorTime: number
  committer: string
  commitTime: number
  subject: string
  /** Full ref names decorating this commit; `HEAD` when HEAD is detached here. */
  refs: string[]
  /** Added in front of a text search because its hash is the text: it does not count for `skip`. */
  extra?: boolean
}

export interface LogFilter {
  text?: string
  regex?: boolean
  matchCase?: boolean
  /** Revisions to show; empty means every branch, remote branch and tag. */
  branches?: string[]
  users?: string[]
  /** Unix seconds. */
  since?: number
  until?: number
  paths?: string[]
  /** The history of one file, followed across renames (an exact path from the repository root, not a pattern). */
  follow?: string
}

export interface LogPage {
  commits: CommitRow[]
  hasMore: boolean
}

export interface FileChange {
  status: string
  path: string
  oldPath?: string
  /** For a multi-commit selection: the file is diffed from `base` (a commit, or the empty tree) to `tip`. */
  base?: string
  tip?: string
}

export interface CommitDetails {
  hash: string
  parents: string[]
  author: string
  email: string
  authorTime: number
  committer: string
  committerEmail: string
  commitTime: number
  message: string
  files: FileChange[]
  /** Changed files left out of `files` because there are too many. */
  moreFiles?: number
  branches: string[]
}

export type ResetMode = 'soft' | 'mixed' | 'hard' | 'keep'

export interface DiffLine {
  kind: ' ' | '+' | '-'
  text: string
  /** Line number in the old file (context and deletions). */
  old?: number
  /** Line number in the new file (context and additions). */
  new?: number
}

export interface DiffHunk {
  oldStart: number
  newStart: number
  /** Function or section name git printed after the hunk range. */
  section: string
  lines: DiffLine[]
}

/** One file's changes in a commit, against its first parent. */
export interface FileDiff {
  path: string
  oldPath?: string
  binary: boolean
  /** The diff was cut short because it is too large. */
  truncated: boolean
  hunks: DiffHunk[]
}

export type RebaseAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop'

export interface PlanItem {
  hash: string
  action: RebaseAction
  /** pick: the final message of its group; reword/squash: this commit's new message. */
  message?: string
}

export type RewriteKind = 'squash' | 'fixup' | 'drop' | 'reword' | 'rebase' | 'undo'

export type ActionRequest =
  | { kind: 'checkout'; target: string; stash?: boolean }
  | { kind: 'branch'; hash: string; name: string; checkout: boolean }
  | { kind: 'tag'; hash: string; name: string }
  | { kind: 'cherryPick'; hashes: string[] }
  | { kind: 'revert'; hashes: string[] }
  | { kind: 'reset'; hash: string; mode: ResetMode }
  | { kind: 'undo'; hash: string }
  | { kind: 'squash'; hashes: string[]; message: string }
  | { kind: 'fixup'; hashes: string[] }
  | { kind: 'drop'; hashes: string[] }
  | { kind: 'reword'; hash: string; message: string }
  | { kind: 'rebase'; plan: PlanItem[] }
  | { kind: 'fetch' }
  | { kind: 'push'; branch: string; hash: string; remote: string; remoteBranch: string; setUpstream: boolean; force?: boolean; expect?: string }
  | { kind: 'renameBranch'; name: string; newName: string }
  /** `force` (after needsForce) deletes the branch only while it is still at `hash`. */
  | { kind: 'deleteBranch'; name: string; force?: boolean; hash?: string }
  | { kind: 'merge'; ref: string }
  | { kind: 'rebaseOnto'; ref: string }
  /** Fetches the upstream of the current branch, then merges it or rebases onto it. A conflict aborts. */
  | { kind: 'pull'; mode: 'merge' | 'rebase' }
  /**
   * Commits exactly `paths` (as listed by changes.list) as they are on disk; whatever else is staged stays staged.
   * No paths: amend only the message.
   */
  | { kind: 'commit'; paths: string[]; message: string; amend?: boolean; noVerify?: boolean }
  /** Back to HEAD. Added files stay on disk, unversioned. A copy is kept: see ActionResult.backup. */
  | { kind: 'rollback'; paths: string[] }
  /** Deletes unversioned files, keeping a copy. */
  | { kind: 'deleteUntracked'; paths: string[] }
  /** Puts back what a rollback or a deletion removed; refused when those files changed since. */
  | { kind: 'restoreBackup'; id: string }
  | { kind: 'stash'; message: string; includeUntracked: boolean; paths?: string[] }
  /** `drop` removes the stash once applied without conflicts (pop). */
  | { kind: 'stashApply'; hash: string; drop: boolean }
  | { kind: 'stashDrop'; hash: string }

export interface RangeCommit {
  hash: string
  subject: string
  message: string
}

export type CheckResult =
  | { ok: true; pushed: string[]; commits: RangeCommit[] }
  | { ok: false; reason: string }

export interface ActionResult {
  ok: boolean
  message: string
  /** HEAD before the action, so the UI can offer Undo. */
  previousHead?: string
  /** The branch is not fully merged: deleting it needs force. */
  needsForce?: boolean
  /** The action worked, but the user should know this too (an autostash that conflicted, say). */
  warning?: string
  /** commit: the new commit. */
  commit?: string
  /** rollback, deleteUntracked: pass it to restoreBackup to undo. Also set when they failed half way. */
  backup?: string
  /** HEAD after the action, to pass as `expect` of an Undo. */
  head?: Head
}

/** An action runs in the background; the page polls it with job.wait until `state` is not 'running'. */
export interface JobStatus {
  id: string
  state: 'running' | 'done' | 'cancelled' | 'failed'
  result: ActionResult | null
  error: string | null
}

/** One file that differs from HEAD. */
export interface ChangedFile {
  path: string
  /** For a rename: the path in HEAD. */
  oldPath?: string
  /** `?` unversioned, `U` unmerged (a conflict). */
  status: 'M' | 'A' | 'D' | 'R' | 'T' | 'U' | '?'
  /** Removed from git but still on disk (`git rm --cached`). */
  keptOnDisk?: boolean
}

export interface ChangesResult {
  head: Head
  operation: RepoInfo['operation']
  /** Sorted by path, at most MAX_CHANGES. */
  files: ChangedFile[]
  truncated: boolean
  /** Changes whenever anything above, or the content of a listed file, may have changed. */
  stamp: string
}

/** What the commit panel needs to amend, or to finish a merge. */
export interface CommitInfo {
  head: Head
  /** The full message of HEAD ('' without commits). */
  lastMessage: string
  /** Remote branches that already contain HEAD: amending it then needs a force push. */
  pushed: string[]
  /** The message git prepared for the merge, cherry-pick or revert in progress. */
  preparedMessage: string | null
}

export interface StashEntry {
  hash: string
  /** `On main: my message`. */
  message: string
  time: number
}

/** What a push of the current branch would do. */
export type PushPlan =
  | {
      ok: true
      branch: string
      hash: string
      remotes: string[]
      remote: string
      remoteBranch: string
      /** The branch tracks nothing yet: the push publishes it and makes the target its upstream. */
      publish: boolean
      /** Commits the remote lacks, newest first (at most 200). */
      commits: { hash: string; subject: string }[]
      more: boolean
      /** Remote commits a push would discard (the branches diverged), newest first. */
      lost: { hash: string; subject: string }[]
      /** The remote branch's commit, for --force-with-lease. */
      remoteHash: string | null
    }
  | { ok: false; reason: string }

export type PatchResult =
  | { ok: true; name: string; size: number; text?: string; tooLarge?: boolean; path?: string }
  | { ok: false; reason: string; exists?: boolean }

/** What a diff tab shows: `files[index]` of commit `hash`; it can step through the other files. */
export interface DiffTabRequest {
  root: string
  hash: string
  files: FileChange[]
  index: number
  workspaceId?: string
  /** The uncommitted changes of `files` (HEAD against the disk); `hash` is then HEAD, or 40 zeros without commits. */
  working?: boolean
}

/** The text of the small file a Git Log tab opens. */
export interface LogTabDocument {
  workspaceId: string
  path: string
  /** Show the history of this file instead of the whole log. */
  history?: { root: string; path: string }
}

/** Files listed per repository by changes.list. */
export const MAX_CHANGES = 5000

declare module 'orca' {
  interface PluginRequests {
    /** Without input: the focused workspace. `prefer` settles which of several same-named ones; `workspace` names one exactly. */
    'repos.resolve': { input: { prefer?: string; workspace?: { id: string; path: string } }; output: ReposResult }
    'repo.refs': { input: { root: string }; output: RefsResult }
    'repo.watch': { input: { root: string }; output: { ok: boolean } }
    'log.page': { input: { root: string; filter: LogFilter; skip: number; limit?: number }; output: LogPage }
    'commit.details': { input: { root: string; hash: string }; output: CommitDetails }
    'file.diff': { input: { root: string; hash: string; path: string; oldPath?: string; base?: string; tip?: string; wholeFile?: boolean; working?: boolean }; output: FileDiff }
    'patch.create': { input: { root: string; hashes: string[]; path?: string; overwrite?: boolean }; output: PatchResult }
    'action.check': { input: { root: string; kind: RewriteKind; hashes: string[] }; output: CheckResult }
    'push.check': { input: { root: string; remote?: string; remoteBranch?: string }; output: PushPlan }
    'repo.dirty': { input: { root: string }; output: { files: string[] } }
    'selection.files': { input: { root: string; hashes: string[] }; output: { files: FileChange[]; moreFiles?: number } }
    /**
     * `expect` is the HEAD the user saw when choosing the action. Actions that commit to, move or rewrite the
     * current branch need it, and are refused when something else was checked out or committed meanwhile.
     */
    'action.start': { input: { root: string; action: ActionRequest; expect?: Head }; output: { jobId: string } }
    'job.wait': { input: { jobId: string; waitMs?: number }; output: JobStatus }
    'job.cancel': { input: { jobId: string }; output: { ok: boolean } }
    'changes.list': { input: { root: string }; output: ChangesResult }
    'commit.info': { input: { root: string }; output: CommitInfo }
    'stash.list': { input: { root: string }; output: { stashes: StashEntry[] } }
    /** Files of a stash, each with `base` and `tip` for file.diff (hash = the stash). */
    'stash.files': { input: { root: string; hash: string }; output: { files: FileChange[]; moreFiles?: number } }
    'tab.open': { input: { workspaceId?: string; history?: { root: string; path: string } }; output: { ok: boolean; reason?: string } }
    /** Opens a file of the project in Orca's editor. */
    'file.open': { input: { root: string; path: string }; output: { ok: boolean; reason?: string } }
    'diff.openTab': { input: DiffTabRequest; output: { ok: boolean; reason?: string } }
  }
  interface PluginPanelEvents {
    'repo.changed': { root: string }
  }
}
