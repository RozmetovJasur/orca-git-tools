# Git Tools (Orca plugin)

Git for [Orca](https://www.onorca.dev) in the spirit of PhpStorm: one log for all repositories of a workspace, a
commit panel, side-by-side diffs, stashes, pull and push, and history rewriting from a right-click menu.

![One log for all repositories, with the details of a commit](docs/log.png)

A fork of [Git Log for Orca](https://github.com/emamalet/orca-git-log-panel) 0.3.1 by Emilien Mamalet (MIT): the
commit graph, filters, diff viewer and history rewriting come from there; many repositories, commits, rollback,
stashes and pull are new.

## Install

```bash
orca plugin install RozmetovJasur/orca-git-tools
```

On Linux the command may be `orca-ide` (`orca` is often the GNOME screen reader). The plugin runs its own worker
process with your user's rights (it starts `git`), so Orca lists what it may do and asks you to approve each version.
Needs Orca 1.4.291 or later and git 2.38 or later.

## Getting started

1. Open the **Git Log** panel in Orca's sidebar; its arrow button opens the log in a wide editor tab.
2. Open the **Commit** panel, tick files, write a message, press **Commit** or **Commit and Push…**.
3. Right-click commits, branches and files for everything else.

| Commit panel | Uncommitted changes |
|---|---|
| ![Files of two repositories chosen for a commit](docs/commit.png) | ![Side-by-side diff of HEAD and the file on disk](docs/diff.png) |

## What it does

- **Log**: every repository found in the workspace folder (four levels deep) in one list, newest first, with a commit
  graph and a colour per repository. Filter by text, hash, branch, user, date, path and repository.
- **Branches**: one tree for all repositories. Check out, create, rename, delete, merge, rebase.
- **Commit details**: changed files as a tree, message, branches that contain the commit, history of a file.
- **Commit panel**: files of all repositories with checkboxes; amend; skip hooks; one message for several repositories.
- **Diff**: committed and uncommitted changes, side by side or unified, whole file, next and previous change and file.
- **Update and share**: fetch, pull (merge or rebase), push with the list of commits, publishing a new branch.
- **Rewrite**: cherry-pick, revert, reset, undo commit, edit message, squash, fixup, drop, interactive rebase, patches.
- **Stash**: stash chosen files or everything, look inside, apply, pop, drop.

## How it treats your work

- Nothing is fetched, committed, pushed or changed by itself.
- A commit holds exactly the files you ticked, as they are on disk. What else you staged stays staged. If a hook
  refuses, nothing has changed.
- An action is refused when another branch or commit was checked out since you looked, by an agent for example.
- **Rollback** and **Delete** keep a copy in the repository's git folder (the newest 50) and offer Undo.
- A merge, rebase, cherry-pick or revert that meets a conflict is aborted. A stash that conflicts is kept.
- If Orca ends in the middle of a commit or rollback, the plugin puts things right when it next opens the repository.
- Force push asks, uses a lease, and is never offered for several repositories at once.

## Limits

- Conflicts are not resolved in the plugin, and parts of a file cannot be committed separately yet.
- Repositories deeper in the workspace whose own settings run programs (filters), or whose git folder is elsewhere, are
  left out until you turn on **Trust nested repositories** in the plugin's settings.
- A hook that clears git's environment and then runs `git add` fails, as it does with `git commit -- file`.
- Repositories with SHA-256 hashes are not supported. A cherry-pick of several commits that stopped is finished in a
  terminal.
- Local workspaces only, no SSH or paired hosts.
- Very large diffs are cut; at most 5000 changed files are listed per repository.
- Tested on Linux. Not tested on macOS or Windows.

## Development

```bash
npm install
npm run types && npm run typecheck
npm test                      # worker and module tests, on temporary repositories
npm run test:ui               # the pages in headless Google Chrome, answered by the real worker
node tests/e2e/harness.mjs    # a demo workspace in a normal browser
```

`src/shared/protocol.ts` is the contract between the pages (`src/ui/`) and the worker (`src/worker/`). Orca runs the
TypeScript as it is: there is no build step and there are no runtime dependencies.

## License

MIT, see [LICENSE](LICENSE).
