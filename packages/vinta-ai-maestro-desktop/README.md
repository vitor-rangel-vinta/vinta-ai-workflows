# vinta-ai-maestro-desktop

Maestro Desktop: one app per computer for many projects. It supervises one
`vinta-ai-maestro ui` per open project, lists what is waiting on you across
them, and raises native notifications. Tauri 2; the Rust side is thin, and each
project's page is the one its `ui` serves. Everything happens in one window:
the project list stays on the left, and a project's page, its prototype
viewer or a pull request's review canvas shows beside it, so switching projects is one click from anywhere. Private: it ships as an app, not as
an npm package. The contract with maestro is in [maestro's SPEC](../vinta-ai-maestro/SPEC.md) §10,
§11 and §13.5.

## Layout

| Path | What it is |
|---|---|
| `src/` | The app's own webview (React, `vinta-design-system`): the project sidebar, Waiting on you, a project's details and check, settings, and the header over a project's page (`src/PageFrame.tsx`, which measures where Rust puts the page). `src/bridge.ts` is everything it asks of Rust, plus a made-up stand-in for a plain browser and the tests. |
| `src-tauri/src/supervisor.rs` | Starts `ui --notify off --handshake-fd 1` per project, reads the handshake line from its stdout, stops it with SIGTERM. |
| `src-tauri/src/attention.rs` | Reads a project's `/api/attention/events` with its read-only attention token; notification text is maestro's fixed vocabulary plus ids. |
| `src-tauri/src/env.rs` | The login shell's environment, read once, so agents' CLIs and version managers are on `PATH`. |
| `src-tauri/src/runtime.rs` | Which Node and maestro to run: the bundled `runtime/`, an override, or (debug builds) this workspace's source. |
| `src-tauri/src/registry.rs` | The project list: paths, names, last opened, where each project's `ui` runs (local, WSL, remote), the notification switch and detail choice. Nothing else. |
| `src-tauri/src/wsl.rs` | WSL projects: lists the distros, reads the distro from a `\\wsl.localhost` path, copies the Linux runtime into the distro, starts and stops `ui` inside it through `wsl.exe`, every value as an argument, and reads `.wslconfig`'s idle setting for the close warning. |
| `src-tauri/src/remote.rs` | Remote projects: accepts only a loopback address with a token, and checks that a `ui` answers there. |
| `src-tauri/src/ui_api.rs` | The operator routes the app calls on a `ui`: a one-time link for Open in browser, the live-run count for the WSL close warning, the running prototype viewers and the project's place on the pr-review server, so a link to a viewer or a review canvas opens in the app. |
| `src-tauri/src/notifier_record.rs` | `~/.vinta-ai-maestro/notifier.json`: the app's pid and its open projects, so their run jobs stay quiet. |
| `src-tauri/src/lib.rs` | State, commands, tray, and the page webviews (a project's page, its prototype viewer and its review canvas) placed over the main area. |
| `scripts/stage-runtime.mjs` | Stages Node 22, maestro's build and the `vinta-ai-workflows` installer into `runtime/` for bundling. |

## Where the tokens are

A `ui`'s operator and attention tokens arrive over the child's stdout pipe and
stay in the Rust process. The app has one window with several webviews in it
(Tauri's multi-webview, the `unstable` cargo feature). The app's own webview,
`main`, draws the sidebar and the main area. A project's page is a webview of
its own, `project-<id>`, that Rust places over the main area. It gets the
operator token from an initialization script that runs only on that `ui`'s
origin; a link out of the page opens in the browser, never in that webview.
The `main` webview is the only one granted the app's commands (the capability
names the webview, not the window, which the pages share), and it never holds
a token. It measures the main area and tells Rust, which keeps those margins
and places the page in front on every resize. Nothing prints a token or writes
one to disk.

The sidebar collapses to a rail of one button per project, under the V of the
wordmark, and the app remembers which way it was left. The sidebar wears the
brand, so a project page inside the app leaves its own out (it knows it is
inside the app from `window.__VINTA_AI_MAESTRO__`), and offers no browser
notification opt-in; Settings turns the app's native notifications on or off
for every project at once.

The one link out of the page that stays in the app is a prototype viewer's,
such as **Open prototype**: when the link's origin is the loopback server of a
running `build-prototype` session, as the project's `ui` reports it, the
viewer opens in the project's prototype webview, `prototype-<id>`, over the
main area, and the page header switches between it and the project's page.
That webview gets no token and no app commands; the viewer's Maestro tab
carries its own scoped token (maestro SPEC §22.4). Any other link out of the
viewer opens in the browser.

A pull request's **Review canvas** link stays in the app the same way
(maestro SPEC §26.3). The canvas is a page of the person's own `pr-review`
server, which serves every project they opened under `/r/<owner>/<repo>/`. So
the app asks the project's `ui` where this project is served
(`GET /api/pr-review`) and keeps a link only when its origin is that loopback
server's and its path is under this project's. It opens in the project's
review webview, `review-<id>`, with a **Review** tab in the page header. That
webview gets no token and no app commands, and any navigation out of the
project's path, the canvas's links to GitHub included, opens in the browser.
The app never starts or stops the review server: the page's **Start review
server** does, through the `ui`.

**Open in browser**, on a project's details, never puts the token in a URL either. The app asks the
project's `ui` for a one-time link (`/open/<ticket>`, good once and for a
minute) and hands that to the operating system. Opening it puts the token in
that browser tab's own `sessionStorage` (maestro SPEC §10).

A remote project's token is pasted, not handed over: the person copies the line
the remote `ui` printed. It is held in memory like the others and is never
written to the project list, so after the app restarts the address is pasted
again. Only a loopback address is accepted, so the app never talks to a `ui`
whose bind was widened past 127.0.0.1.

## Projects in WSL and on other machines

- **WSL.** On Windows, **Add WSL project** lists your distros and takes the
  project's Linux path; adding the folder through `\\wsl.localhost\<distro>\…`
  does the same. The app runs
  maestro inside the distro on a Linux runtime the Windows installer carries
  (`runtime-linux/`, staged by the release workflow's `linux-runtime` job and
  bundled by `scripts/release-config.mjs`), copied into
  `~/.local/share/vinta-ai-maestro/<version>/` on first use. If Windows cannot
  reach the `ui`'s port, the app says which WSL networking setting to look at.
  Closing a WSL project that still has runs going warns first: once the app
  stops holding the distro open, WSL may stop it when idle, and the runs with
  it (they resume when the project opens again). Setting
  `instanceIdleTimeout=-1` under `[general]` in `.wslconfig` turns the warning
  off. The WSL code is unit-tested on every OS; driving a real distro needs a
  Windows machine.
- **Remote.** Start `vinta-ai-maestro ui` on the other machine, forward its port
  (`ssh -N -L 47123:127.0.0.1:47123 devbox`), then **Add remote project** and
  paste the line it printed. The app starts nothing there; closing disconnects.

## Developing

```bash
pnpm install
pnpm --filter vinta-ai-maestro-desktop tauri dev
```

A debug build runs this workspace's maestro source with the `node` on your
login shell's `PATH` (Node 22 or later). `pnpm dev` alone serves the window in a
browser against made-up projects.

## Checks

```bash
pnpm run typecheck && pnpm test
```

```bash
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets && cargo test --manifest-path src-tauri/Cargo.toml
```

The smoke test starts a real `ui` on a temporary repository, reads its
handshake and attention snapshot, and checks that the attention token is
refused on an operator route:

```bash
cargo test --manifest-path src-tauri/Cargo.toml -- --include-ignored
```

### Driving the app from a test

The `e2e` cargo feature lets [vinta-e2e](../vinta-e2e/README.md) drive the
window: WKWebView has no automation port, and tauri-driver does not run on
macOS. It is for debug builds only, and a release build with it does not
compile.

```bash
pnpm tauri build --debug --no-bundle --features e2e
```

Such a build serves a driver only when `VINTA_AI_MAESTRO_DESKTOP_E2E` names a
file. It listens on `127.0.0.1` at a free port and writes `{port, token, pid}`
there, readable by the owner only. Every request carries the token as a bearer
token. It can list the app's webviews (`main`, `project-<id>`,
`prototype-<id>`, `review-<id>`), run a script in any of them and return its result, load a
URL in one through its own navigation rules, read and place the window (kept
on top, for the screen recording; placing it by a page's label also brings
that page to the front), quit the app, and answer the next folder picker in
place of the native panel. With it on:

- `VINTA_AI_MAESTRO_DESKTOP_DATA_DIR` moves the app's project list and settings
  out of the user's own.
- `VINTA_AI_MAESTRO_DESKTOP_NODE` and `VINTA_AI_MAESTRO_DESKTOP_CLI` pick the
  maestro build, as in any build, and `VINTA_AI_WORKFLOWS_CLI` then picks the
  installer the page's install step runs.

## Building

```bash
pnpm run stage --node /path/to/node22
```

```bash
pnpm tauri build
```

`stage` refuses a Node that is not 22 and a maestro whose version differs from
the app's. It stages maestro's production dependencies as real directories,
because Tauri copies resources without their symlinks, and refuses any link it
cannot drop. It replaces `runtime/` each time, and `--dry-run` prints the plan.
Each platform's build machine stages its own, because maestro's native modules
are installed for the platform that stages them.

## Releasing

The app, maestro and the skills installer share one version
([`scripts/lockstep.mjs`](../../scripts/lockstep.mjs) sets and checks it in every
manifest; `tauri.conf.json` reads it from this `package.json`). The release tag
that publishes the npm packages also runs
[`maestro-desktop-release.yml`](../../.github/workflows/maestro-desktop-release.yml).
Per platform it:

1. stages the runtime;
2. signs the runtime's nested code (`scripts/sign-runtime.mjs`): on macOS each
   Mach-O one by one with the hardened runtime, `node` with
   `src-tauri/node.entitlements.plist`; on Windows `node.exe` and the `.node`
   files;
3. writes `src-tauri/tauri.release.json` from CI secrets and variables
   (`scripts/release-config.mjs`), so no key, endpoint or signing command is
   committed;
4. builds a `.dmg`, an NSIS installer, an AppImage and a `.deb`;
5. attaches them to the version's GitHub release (the one the release tag
   announces; created as a draft if it does not exist yet).

A pull request that touches the pipeline runs the same builds without
attaching anything, and `workflow_dispatch` with a `tag` rebuilds and attaches
a release's installers from any ref.

Each piece that needs an account turns itself off when its secrets are missing,
and the installers are then unsigned. The workflow's header lists the secrets.
Every script has a `--dry-run`.

**Updates** are Tauri's updater, compiled in only with the `updater` cargo
feature, which the release build turns on when it has an updater key. An update
is verified against the public key before it installs, and it installs only when
the person asks, from Settings, because the app restarts.

**Open before the first signed release:**

- An Apple Developer ID certificate and a notarization login.
- An Artifact Signing (Azure) account for Windows.
- An updater key pair.
- A host for the update manifest that the app can read without credentials.
  This repository is private, so its release downloads are not that host.

## Setting a project up

The runtime carries the `vinta-ai-workflows` installer (it has no
dependencies), and each `ui` gets its path as `VINTA_AI_WORKFLOWS_CLI`. A project
without the bootstrap skills opens, and its New feature page offers to install
them: it shows what the installer would copy (`install --copy --dry-run`) and
writes only when you confirm. The hosted setup session then interviews you
(maestro SPEC §21.6).

## Not done yet

- A notification click does not open its project: the notification plugin has
  no click callback on desktop. Waiting on you does.
- The prototype's own setup screens. A project that needs setup opens anyway,
  and its page installs the bootstrap skills and runs the hosted bootstrap
  (maestro SPEC §21.6).
- The WSL close warning covers **Close project** only. Quitting the app from
  the tray closes every project without it.
- A remote project whose `ui` restarts stays listed as open until it is closed
  and connected again with the new address.
- Writing the update manifest (`latest.json`) to the update host: it waits for the host.
