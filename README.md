<div align="center">

<img src="assets/readme/hero.svg" alt="account-sync: one Code tab, every account. A Claude Code mod that copies sessions, projects and backlog between the Claude accounts on this computer." width="100%" />

<br />
<br />

<img src="https://img.shields.io/badge/version-0.2.1-89b4fa?style=flat-square&labelColor=11111b" alt="Version 0.2.1" />
<a href="https://github.com/thejacedev/account-sync/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/thejacedev/account-sync/test.yml?branch=main&style=flat-square&label=tests&labelColor=11111b" alt="Tests" /></a>
<img src="https://img.shields.io/badge/Claude%20Code-mod-cba6f7?style=flat-square&labelColor=11111b" alt="A Claude Code mod" />
<img src="https://img.shields.io/badge/platform-Linux%20%C2%B7%20macOS%20%C2%B7%20Windows-a6e3a1?style=flat-square&labelColor=11111b" alt="Runs on Linux, macOS and Windows" />
<img src="https://img.shields.io/badge/data-stays%20local-f9e2af?style=flat-square&labelColor=11111b" alt="Your data stays local" />
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-94e2d5?style=flat-square&labelColor=11111b" alt="MIT license" /></a>

<h3>
  <a href="#-install">Install</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#-use">Use</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#-how-it-works">How it works</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#-how-it-protects-your-data">Safety</a>
  <span>&nbsp;·&nbsp;</span>
  <a href="#-develop">Develop</a>
</h3>

<p>
  A Claude Code mod that keeps the Claude desktop app's <b>Code tab</b> in step across every Claude account
  signed in on one computer. Start a session under one account, switch accounts, and the session, its project
  and your backlog are already there.
</p>

<img src="assets/readme/demo.svg" alt="A session in the desktop app's Code tab. /sync-accounts dry reports what would be copied without writing anything: 2 new sessions, 1 updated, 2 projects and 4 backlog items. /sync-accounts then copies them. The output is an example." width="100%" />

</div>

> [!WARNING]
> **Unofficial.** Not affiliated with or supported by Anthropic. The mod reads and writes the desktop app's own data files, and their format can change with any app update. Back up the data folder before the first run.

<img src="assets/readme/divider.svg" alt="" width="100%" />

## 💡 Why account-sync?

The desktop app keeps a separate Code tab for each account. Sign in to another one and your sessions, projects and backlog are gone until you switch back. This mod copies them across, so every account on the computer shows the same work.

<table>
  <tr>
    <td width="25%" valign="top">
      <h3>🔀</h3>
      <b>Switch freely</b><br />
      <sub>Work and personal accounts on one machine see the same sessions, projects and backlog.</sub>
    </td>
    <td width="25%" valign="top">
      <h3>🔒</h3>
      <b>Stays on your machine</b><br />
      <sub>It copies files between account folders on this computer. Nothing is uploaded.</sub>
    </td>
    <td width="25%" valign="top">
      <h3>⚡</h3>
      <b>Hands-off</b><br />
      <sub>It runs by itself after every turn, at most once a minute, and tells you when it copied something.</sub>
    </td>
    <td width="25%" valign="top">
      <h3>🛟</h3>
      <b>Careful by design</b><br />
      <sub>It never writes to the account in use, swaps files in whole, and backs up before changing projects.</sub>
    </td>
  </tr>
</table>

## 🔄 How it works

<img src="assets/readme/how.svg" alt="The mod reads sessions, archive state, projects and backlog from the account in use, which stays read-only, and writes copies into every other account on the same computer. It runs after each turn, at most once a minute, and the newest copy of a session wins." width="100%" />

Everything lives in the desktop app's data folder:

| OS | Data folder |
| --- | --- |
| Linux | `~/.config/Claude` |
| macOS | `~/Library/Application Support/Claude` |
| Windows | `%LOCALAPPDATA%\Claude-Data\claude_…` on newer builds. Others use `%APPDATA%\Claude`, or for the Microsoft Store build `%LOCALAPPDATA%\Packages\Claude_…\LocalCache\Roaming\Claude` |

Inside it:

| Data | File | What happens |
| --- | --- | --- |
| 💬 Sessions | `claude-code-sessions/<account>/<org>/local_*.json` | The newest copy of each session is written to every other account |
| 🗄️ Archive state | `claude-code-sessions/<account>/<org>/archived-sessions.idx` | Archiving or unarchiving follows the session |
| 📁 Projects | `ccd-session-presets.json` | A project missing from an account is added to it |
| ✅ Backlog | `claude-code-sessions/<account>/<org>/backlog/tasks.json` | An item missing from an account is added to it |

It only copies between account folders on the same computer. Nothing is uploaded, and it does not sync between machines.

## 📋 Requirements

- **Claude Code** with support for mods (plugins made of function hooks).
- **The Claude desktop app**, with the Code tab used at least once by two or more accounts on this computer.
- **Linux, macOS or Windows.**

> [!NOTE]
> **Windows support is new.** CI runs the whole mod on a real Windows machine, in a real Claude Code session, against a made-up data folder. With the real Windows desktop app it has been reported working by one user so far. Run `/sync-accounts dry` first, and please open an issue if the report looks wrong.

## 📦 Install

At the prompt of a terminal session:

```
/plugin install account-sync --marketplace thejacedev/account-sync
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

<details>
<summary><b>From a shell</b></summary>
<br />

```bash
claude plugin install account-sync --marketplace thejacedev/account-sync
```

</details>

<details>
<summary><b>In the desktop app</b>, where <code>/plugin</code> does not run</summary>
<br />

Click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `thejacedev/account-sync`, then **Add plugin**.

</details>

## 🚀 Use

The mod runs by itself: five seconds after a session starts and one second after each turn completes, at most once a minute. A toast appears when it copied something.

It syncs only from a session started in the desktop app's Code tab, under the account that is signed in. Anywhere else, such as a plain terminal session, it reports that nothing was synced and writes nothing to any account.

| Command | What it does |
| --- | --- |
| `/sync-accounts` | Sync now and print a report |
| `/sync-accounts dry` | Report what would be copied, and write nothing |
| `/sync-accounts status` | Show the report from the last run |

> [!TIP]
> Try `/sync-accounts dry` first to see what a real run would do.

## 🔒 How it protects your data

- **The account in use is never written.** The mod finds the signed-in account and treats its folder as read-only. Changes you make under another account flow back the next time you are signed in there.
- **Account-specific fields stay put.** Bridge sessions and scheduled-task ids are never copied across. A first copy takes the target account's own connectors (the source's only when the target has no session of its own to borrow them from) and points at the target's matching project, or at the local environment when no project matches. Later updates keep whatever the target copy already holds in those fields.
- **Deletes are conservative.** Deleting a session removes only the copies this mod made, never a session that started in another account. If a folder loses more than half its sessions at once (five or more), the mod treats the folder as unreadable and deletes nothing.
- **Writes are atomic where the OS allows it.** Each file is written to a temp file beside it and swapped in whole: with `mv` on Linux and macOS, with `move /y` on Windows. Inside the Windows app's `Claude-Data` folder Windows refuses that rename, so there the temp file is copied over the old file instead, which is not a single step.
- **Projects are backed up.** `ccd-session-presets.json` is copied to `ccd-session-presets.json.account-sync.bak` before each change.
- **One sync at a time.** A lock folder at `~/.claude/account-sync/lock` (under `%USERPROFILE%` on Windows) stops two sessions syncing together. A lock older than two minutes is treated as stale.
- **The token cache is not read.** The mod does not read the app's `config.json` itself. It learns the signed-in account from one field of it, `lastKnownAccountUuid`: on Linux and macOS `grep -o` prints that field alone. On Windows `findstr` prints the whole line the field is on: the app writes one field per line, and the mod takes the account only from a line that holds nothing else.
- **On Windows, `cmd.exe` gets plain names only.** `move`, `del`, `mkdir` and `rmdir` exist only inside `cmd.exe`, so the mod runs them there, with the folder as the working folder and a bare file name as the argument. A name with anything but letters, digits, `.`, `_` and `-` is refused, and so is a network folder.
- **An old data folder is left alone.** Windows can keep a data folder from an earlier install, or from before the app moved its data, beside the one the app uses now. The mod syncs only in the folder that holds the session it runs in.

The mod keeps its own bookkeeping in `~/.claude/account-sync/state.json` (`%USERPROFILE%\.claude\account-sync\state.json` on Windows): what it has seen, which copies it made, and which sessions were deleted.

<img src="assets/readme/divider.svg" alt="" width="100%" />

## 🧰 Develop

```
.claude-plugin/plugin.json        manifest
.claude-plugin/marketplace.json   lets the repository be installed from
hooks/hooks.json                  names the hooks module
hooks/register.ts                 hooks, the /sync-accounts command, the engine calls
hooks/platform.ts                 what differs per OS: the data folders and the file commands
hooks/sync.ts                     the sync logic, free of any engine call
tests/sync.test.ts                the sync logic against an in-memory disk
tests/platform.test.ts            the exact commands each OS is given
tests/register.test.ts            the whole mod against a simulated Linux and Windows machine
tests/machine.ts                  that simulated machine
scripts/os-check.mjs              runs the real file commands of the OS it is on, in a temp folder
scripts/e2e.mjs                   runs the whole mod in a real session, against a made-up data folder
assets/readme/                    the animated SVGs this page uses
.github/workflows/test.yml        CI: validates the mod, runs the tests and both scripts
```

Run the mod straight from a clone, for one session:

```bash
claude --plugin-dir /path/to/account-sync
```

Or for every session, including those the desktop app starts, name the folder in the `env` block of `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/account-sync" } }
```

> [!IMPORTANT]
> Load it one way only. A clone named in `CLAUDE_CODE_PLUGIN_DIRS` and a marketplace install of the same mod would both run.

Check and test it:

```bash
claude plugin validate .
```

```bash
claude plugin test .
```

The tests stand in for `mv`, `grep`, `cmd.exe` and the other programs the mod starts. To run the real ones of the OS you are on, in a temp folder (needs Node 22.18 or newer):

```bash
node scripts/os-check.mjs
```

And to run the whole mod in a real Claude Code session, against a made-up data folder in a made-up home folder under the temp folder (your own data is not touched):

```bash
node scripts/e2e.mjs
```

CI runs the first two commands on Linux and both scripts on Linux, macOS and Windows, on every push to `main` and on every pull request. None of them needs a login, so the workflow uses no secrets.

`tsconfig.json` extends `.claude-plugin/types/tsconfig.json`. Claude Code writes that types folder the first time it loads the mod, and it is git-ignored, so type-checking works once the mod has loaded.

## 📄 License

[MIT](LICENSE)

The graphics on this page embed subsets of [Inter](https://github.com/rsms/inter) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), both under the [SIL Open Font License 1.1](https://openfontlicense.org).

<img src="assets/readme/divider.svg" alt="" width="100%" />

<div align="center">
  <sub><a href="LICENSE">MIT</a> © Jace Sleeman · Built by <a href="https://github.com/thejacedev">@thejacedev</a></sub>
</div>
