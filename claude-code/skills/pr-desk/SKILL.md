---
name: pr-desk
description: Desk for my own pull requests, with a local web UI and a SQLite state. Tracks my open PRs across followed repositories (lanes - needs my answer, CI failing / conflicts, waiting for review, approved, drafts, local work), shows the review feedback where a reviewer has the last word, drafts replies (by me, by a headless Claude job, or by the PR's Claude session) for me to edit and post, and attaches a worktree to every PR (finding the Claude Code worktree I already work in) with an interactive Claude session in tmux and a shell pane beside it. Also starts new work from a prompt (topic branch from the latest base in its own worktree) and registers local work-in-progress worktrees. Use when asked about my PRs ("what do I need to answer", "my open PRs", "reply to the review on 27869"), to open a Claude session or shell for a PR, to start new work or register a worktree, or when acting as its worker (prompts that start "You are a headless worker for the pr-desk skill").
argument-hint: "[ui] | sync | list | <PR number> | new --branch B --prompt \"…\" | register <path> | worker"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep
---

# PR desk

```bash
PDK=~/.claude/skills/pr-desk/scripts/pdk.mjs
[ -f "$PDK" ] || PDK=~/workspace-pulsar/pulsar-contributor-toolbox/claude-code/skills/pr-desk/scripts/pdk.mjs
node "$PDK" doctor
```

| | owns |
|---|---|
| **`pdk` engine** (SQLite in `~/.claude/pr-desk`, `PDK_HOME` overrides) | GitHub reads, lanes, feedback and who has the last word, worktrees, tmux windows, posting replies and pushing (only on a UI click) |
| **Claude** — headless jobs and interactive sessions in tmux | drafting answers and plans, code changes in the PR's worktree, reply drafts (`pdk reply`) |
| **The human**, in the web UI and tmux | every word that posts, every push, what to work on |

No API key: sessions and jobs run on the user's Claude Code login. Node 24, no dependencies; GitHub through `gh`.

## Routing

| The user says | Do |
|---|---|
| `/pr-desk`, "my PRs", "open the desk" | `node "$PDK" ui --open` (starts the server if needed; default port 8768); report the lanes in two lines (`node "$PDK" list`) and give the link |
| first use / "follow apache/pulsar" | `node "$PDK" repo add <owner/name> --checkout <clone>` (or `repo here` inside the clone), then `sync` |
| "what do I need to answer" | `node "$PDK" sync` then `node "$PDK" list --lane answer`; for one PR `node "$PDK" feedback <N>` |
| "open Claude / a shell for 27869" | `node "$PDK" open <N>` / `node "$PDK" shell <N>` |
| "start working on X" | `node "$PDK" new --repo R --branch <prefix-topic> --title "…" --prompt "…"` (or the UI's **New work…**) |
| "register this worktree" | `node "$PDK" register <path> [--open continue]` |

Then stop: posting and pushing are the human's clicks in the UI. No CLI command posts to GitHub or pushes.

## Lanes

Derived on every sync (every 10 minutes while the server runs, and on demand), never set by hand:

- **Needs my answer** — a reviewer has the last word: an unresolved thread whose last comment is someone else's; a review body asking for changes or commenting (only each reviewer's latest one); a conversation comment no later comment of mine answers (my comment answers everyone before it when it mentions nobody, else the people it @mentions). Bots and the repo's `ignoreAuthors` do not count. "No reply needed" marks one handled until that person writes again.
- **CI failing / conflicts**, **Waiting for review** (nothing waits on me), **Approved**, **Draft PRs**.
- **Local work** — a worktree with no PR yet; it moves to its lane when a PR of mine for its branch appears.
- **Parked** — snoozed (3d, 14d, until new activity: a new head or someone else's word) or parked. **Merged / closed** — the last two weeks.

## Repository settings

Per repository (Settings, or `node "$PDK" repo set <owner/name> …`), besides the checkout, remotes, base branch and ignored authors:

- **Instructions** — my rules for Claude on that repository's PRs. They go into the brief, every prompt the desk types into a session, and the drafting jobs' prompts, and override the general rules where they differ.
- **Context command** — a shell command, run in the worktree with `PDK_REPO`, `PDK_PR`, `PDK_PR_URL`, `PDK_BRANCH`, `PDK_BASE`, `PDK_HEAD`, `PDK_WORKTREE` and `PDK_ITEM` set, whose output (up to 24 000 characters, 30 s) adds context for one PR or piece of work: in the brief and the headless jobs' prompts; session prompts point at `node "$PDK" context <item>` instead of repeating it. A failure is shown, not hidden. Printing nothing is fine.

Both live in the desk's database only. Sessions and jobs cannot change them (`repo set` refuses inside one).

Several repositories can share one checkout (for example a public repository and a private one that mirrors it, each with its own remote). A worktree's branch then belongs to the repository whose upstream or push remote it pushes to or tracks, else the one whose remote has the branch, else the first by name; Register and the worktree list follow that.

## Worktrees

Every PR gets a worktree in the repository's checkout. When a PR is first tracked (and whenever it has none) the desk looks for one I already work in, best match first: a worktree that has the PR branch checked out; one whose branch tracks or pushes to the PR branch; one detached or on another branch exactly at the PR head (not one merely ahead of it: a stacked PR's branch is too). Claude Code's worktrees (`.claude/worktrees/`) win ties. Otherwise "Create worktree" (or opening Claude) adds `<checkout>/.claude/worktrees/<branch>` on the local branch (created from the PR head and tracking the remote the head lives in; a lagging local branch is fast-forwarded). The desk removes only worktrees it created, never forced.

The Branch & CI tab shows the worktree against the PR head (to push / behind the PR), uncommitted changes, commits on top of the base and how far behind the base it is, failing checks with links. **Push** is a fast-forward to the PR branch (also from a worktree that has it under another name, unless that branch tracks a different one), to the remote the PR's head repository is, checked against the remote's push URL in the worktree itself; local work pushes to my fork, never upstream by default; **Force push (lease)** leases on the PR head the desk knows; **Fast-forward to the PR head** when it was pushed from elsewhere. Base branches are never pushed.

## CI

The CI panel (Branch & CI) on an open PR:

- **Investigate CI and fix…** — one round in the PR's Claude session: for each failing check, find out why (investigate-ci), fix what this change broke when the fix is small and clear (a new commit, never a rewrite of pushed commits), leave flaky or unrelated failures alone, and bring anything larger (another approach, loosening or skipping a test, work outside the PR, unsure) back as a question. Claude reports with `pdk ci-report i<id> --outcome fixed|flaky|decide|none --summary "…" [--options "a|b"]`; the report and any question show on the panel. Nothing is pushed.
- **Take CI to green…** — a watch the server runs (re-reading the PR every 2 minutes): each new failure on the head (a new head or new failed jobs) goes to the session as the next round; a reported fix is pushed (fast-forward, if "push the fixes" is ticked, else it waits for my Push); a "flaky" report reruns the failed jobs (`gh run rerun --failed`, retried until the run can be rerun; else it asks me); a question, uncommitted changes after a fix, a worktree behind the PR, a failed push, no report for two hours, or reaching the round limit (default 5) stop it for my answer: an option button, or text typed into the session. It ends when every check on the head passes, or the PR closes. Ticking push/rerun when starting is what authorizes those actions for this PR; Claude itself never pushes, reruns or posts.
- **Rerun failed jobs** — the failing checks' workflow runs, after a confirmation.

## Claude sessions in tmux

One window per item in the tmux session from Settings (default: the attached one), running `claude` in the worktree with `references/session-system-prompt.md` appended and `PDK_ITEM`, `PDK`, `PDK_HOME` in its environment.

- **Start / Show / Resume Claude** — switches to the open window; else resumes the item's conversation; else starts a new one oriented by a short prompt (the brief, where the work stands). "more…" offers a new conversation instead.
- **Attaching a worktree I worked in with Claude resumes that conversation** (on sync, Create worktree, Register): the latest conversation started in the worktree; for a subagent's worktree (`.claude/worktrees/agent-<id>`, which has none of its own) the conversation that spawned the agent, found through its `subagents/agent-<id>.meta.json`, resumed in its own directory with the worktree added (`--add-dir`). Its first prompt tells it the desk now tracks the PR and where the worktree is. A conversation another `claude` process has open is not resumed twice.
- **A conversation already open in another tmux window** (a session another tool started in the same worktree) is not opened a second time by Resume or "continue the directory's latest conversation", and the button reads Show Claude. Open conversations are found by Claude Code's `sessions/<pid>.json` records, else by the id on the command line. Then: the desk uses that window as the item's (Start / Show / Send, Peek and Shell work on it) and, when done, only lets go of it, never closes it. Outside tmux it asks to close the other process first. Prompts typed there name `pdk` by its path, since that window lacks the desk's environment.
- Prompts are typed in once Claude shows its input box; when it does not (a trust or login question) the Session tab shows "Send the waiting prompt now". Send refuses while a question or permission prompt is open (Enter would answer it).
- **Shell** — splits the window with a shell in the worktree on the right (made once, tagged, then selected). Send, Peek and prompts always target Claude's pane.
- **Send…** — free text or a preset: *address the ticked feedback in code, then draft replies*, *update the ticked reply drafts to the latest changes*, *investigate CI and fix*, *merge the latest base*, *revise the local changes per my comments on the diff*, *commit the uncommitted changes*, *push and create the PR* (pulsar-create-pr for apache/pulsar), *where does this stand*. A closed window is started first.
- **Peek** — the Session tab shows Claude's pane live.
- **Terminals** (page) — every Claude Code session in a tmux pane, the desk's and any other, read from its screen: idle, text in the input box, working, or a question open, and whether the status line asks for `/restart` to apply an installed update. "Restart idle sessions that need it" types `/restart` into those; "/model default in idle sessions" types `/model default` into every idle one, so they leave a pinned model after a model upgrade. Only an idle session at an empty input box is typed into, checked again just before typing; the others are left until they are idle. Each row also has Show (switch to it in tmux), Peek (live view), Shell (a PR's worktree shell) and Close (ends the session, and its window when only a worktree shell is left; one that is not idle only with force). Closed sessions are listed with their conversation (from Claude Code's `sessions/<pid>.json`) under "Recently closed", where Resume opens it again: a PR through its Start, any other with `claude --resume` in its directory. CLI: `pdk terminals [--restart | --model-default] [--pane %12]`. Type into terminals only when I ask.

## Answering review feedback

The Feedback tab lists each piece with its whole conversation, Claude's assessment when there is one, and a reply box saved as you type. With a worktree, a review thread also shows the lines it is about (its range highlighted, "more context" widens it), read at the commit the reviewer saw: the PR head, the commit an outdated thread was made on, or the base for removed lines; a chip says when those lines moved or changed in the worktree.

1. Draft replies: type them; or **Draft answers with Claude**: for each selected piece (default: all needing an answer) Claude decides CHANGE / DONE / EXPLAIN / DISAGREE / QUESTION and drafts the reply, a plan for code changes and private evidence. By default this runs **in the PR's Claude session** — the conversation that made the changes, resumed or started when no window is open — which pipes its answers JSON into `pdk job import <job> --file -`, so the replies come from the same context as the code. Settings can switch it to a separate headless job instead (model `opus` by default, denied writes to the worktree, its state checked afterwards). Or **Address in session…** sends the ticked feedback to the session to change the code, commit, and draft replies with `pdk reply`. My own drafts are never overwritten (Claude's text appears beside it as a suggestion, also from `pdk reply`).
2. Edit; tick "resolve after posting" for threads. **Resolve** / **Unresolve** on a thread changes it on GitHub right away without posting anything. Opening a PR whose copy is over two minutes old re-reads it from GitHub (threads resolved or answered there). All shown feedback starts selected (untick, or Select all / Unselect all). The tab's **Instructions for Claude** box goes with "Draft answers" and "Address in session…" (cleared once sent); each card's **For Claude** box holds instructions for that piece alone (private), which reach the session's address prompt, `pdk feedback` and the drafting jobs. Once a prompt carried them and Claude drafted that reply (`pdk reply` or a job's import), they move to the card's *Earlier instructions* and are not sent again; the box is empty for new ones (text typed after the prompt went out stays). **Draft answers with Claude** on pieces that have a draft by Claude revisits it (`currentDraft`), following the tab's and the cards' instructions.
3. When the code moved on after a draft was written, its card says "draft older than N commits / uncommitted files" (commit times, and the modification times of uncommitted files). **Update drafts to the changes…** asks the PR's session to check the selected drafts against the code as it is now and rewrite only those that no longer match (`pdk reply`; my own drafts stay, its text goes beside them as a suggestion).
4. **Post N replies…** reloads the drafts and shows exactly what posts as me; a draft changed after that preview is refused. Thread replies go into the thread; conversation and review replies become one PR comment quoting the point and @mentioning its author. Refused outright: uncommitted changes in the worktree (replies would describe code that is not on the PR); the dialog lists them and offers **Commit and push first** with a commit message (`git add -A`, commit, fast-forward push, then post; nothing posts if a step fails). Refused until acknowledged (all at once, ticks kept): unpushed commits in the worktree (a reply would point at nothing) and the outgoing-text lints (pipeline mechanics, security disclosure). For unpushed commits the dialog offers **Push them first** (ticked when a fast-forward can do it: the push runs before anything posts, and a refused push posts nothing) or Post anyway. **Request a re-review** lists the people the replies answer (reviewers ticked, conversation commenters not; never me or bots); once their reply has posted, GitHub is asked to request their review again. Held back: a reply whose thread got a new comment, or whose author wrote again, since it was drafted.

## Reviewing local changes before they are committed and pushed

The **Changes** tab shows the worktree's diff with my comments on its lines, for Claude to revisit before anything is committed or pushed. Scopes: **Not pushed yet** (default: against the PR head, or the pushed branch / merge base for local work, so unpushed commits, uncommitted and untracked files), **Uncommitted only** (against HEAD), **Whole branch vs base** (against the merge base).

1. Click a line number to comment (shift-click a second line for a range; removed lines anchor on the old side), or **Comment on file**. Comments are drafts, saved in the desk (`change_comments`), with the lines they were made on.
2. **Send N comments to Claude…** opens Send with the *revise per my comments* preset: each comment with its file:line and diff lines. The session edits the files and leaves its revisions **uncommitted**, then marks each comment with `pdk comment-done <id> --note "…"`; the note shows beside the comment. Sent comments are marked sent.
3. Look at the diff again (Refresh). A comment stays on its line while that line reads the same; otherwise it is listed above the diff with its snippet. **Reopen** or edit one that is not settled (it becomes a draft again), then send again.
4. **Commit…** asks the session to commit (revisions of unpushed commits folded in with `--fixup` + autosquash, never rewriting pushed commits); then **Push** on Branch & CI.

## New work and registering

- **New work…** — repository, title (the branch name is derived with Settings' prefix, e.g. `lh-`), base (default master), prompt. Fetches the base from the upstream remote, creates the branch in `<checkout>/.claude/worktrees/<branch>` with my fork as its push remote, puts it in Local work, and starts Claude with the brief and the prompt.
- **Register worktree…** — lists the followed clones' worktrees on topic branches that are not on the desk (newest first, with uncommitted counts and their last Claude conversation; backport `bpt/` branches left out; filterable), or takes a path. A branch with an open PR of mine links to it (an old closed PR that reused the branch name does not); else local work. Optionally starts Claude: resuming its earlier conversation, or a new one.

## Session and worker commands

Sessions (and the user) use: `node "$PDK" brief <item>`, `context <item>`, `feedback <item> [--ids 3,5] [--all]`, `reply <feedback-id> --body-file f [--resolve]`, `comments <item> [--all]`, `comment-done <comment-id> --note "…"`, `ci-report <item> --outcome … --summary "…"`, `ci <item>`, `show <item>`. `<item>` is `i<id>`, a PR number, or a worktree path; inside a session `$PDK_ITEM` is the default.

A headless worker (prompt starts "You are a headless worker for the pr-desk skill"): `node "$PDK" job show <job>` (the PR, the worktree, whether it is at the PR head, each piece of feedback with its conversation), read the code at the PR head, write the job's `answers.json` as `{"answers": [{"feedbackId", "verdict", "reply", "resolve", "plan", "evidence"}], "summary"}`, `job import <job> --file …`, then `job done <job> --summary "…"` or `job fail <job> --reason "…"`. Replies are public: first person, short, specific; no tooling or review-pipeline talk; never disclose a security issue.

## Status and recovery

- `node "$PDK" doctor`, `list [--lane L]`, `show <item>`, `jobs`, `job log <id>`; the UI's Jobs and Activity pages.
- A job running when the server stopped is marked failed on the next start; queue it again.
- State: `~/.claude/pr-desk/desk.sqlite`; per-item briefs, prompts and job dirs under `items/`, job logs under `logs/`. Server address: `servers.yaml` key `pdk` (see `scripts/lib/listen.mjs`).
- Tests: `node --test test/desk.test.mjs` (fake `gh`, temporary git repositories).
