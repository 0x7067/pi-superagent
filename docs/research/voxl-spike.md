# Spike: Voxl as the "watch and take over" screen of a bot's computer

Date: 2026-11-20. Voxl version tested: v0.4.0 (tembo/voxl tag `v0.4.0`, released 2026-11-19). Host: arm64 Mac, Docker 29.8.2 (OrbStack).

## Result

Voxl works as the watch-and-take-over screen. One container ran Xvfb, openbox, a headful Chromium and voxl. An agent drove that Chromium over CDP while a person, through voxl's web viewer, watched the same screen live and typed and clicked into it. The two halves completed one login together: the agent filled the username over CDP, and the "person" typed the password and clicked Login through the viewer. The CDP side then saw `/secure` and "You logged into a secure area!".

The browser stays logged in across container stops when two conditions hold. Both were measured:

1. Chromium's `session.restore_on_startup = 1` preference is set. Without it, Chromium deletes session cookies (cookies with no expiry, like this site's `rack.session` and many SSO cookies) at startup, and the login is lost even though the profile directory survives.
2. The stop path either closes Chromium cleanly over CDP (`Browser.close`) or comes at least 30 s after the last cookie change. A plain SIGTERM 1 s after login lost the login, and so did a SIGKILL 2 s after login. Chromium writes cookies to disk in batches, and a signal does not force the pending batch out.

On Cloudflare, every piece fits on paper: an amd64 image of about 358 MB compressed, a `standard-1` or `standard-2` instance, the viewer and CDP reached through the Durable Object with `getTcpPort(port).fetch()` (Cloudflare documents WebSocket upgrades through that path), and the profile persisted outside the ephemeral disk. None of this was deployed in the spike: the Cloudflare half is desk research, marked UNVERIFIED where it applies.

## What I ran

The image and scripts are in [`voxl-spike/`](voxl-spike/), with three of the screenshots in
[`voxl-spike/evidence/`](voxl-spike/evidence/); the other screenshots and the build logs stayed with the spike's
scratch folder.

All files are in `/Users/pedro/.cache/claude-tmp/claude-501/-Users-pedro-hq/06398e2f-a6ce-4966-98d6-92cc4dd1f615/scratchpad/voxl-spike/`:

- `Dockerfile`: a two-stage build. Stage 1, `rust:1-slim-trixie` plus `libx264-dev libyuv-dev libopus-dev libxcb1-dev clang esbuild`, runs `cargo build --release --locked --no-default-features` (no PulseAudio). Stage 2, `debian:trixie-slim` plus `xvfb openbox chromium fonts-liberation libx264-164 libyuv0 libopus0 xdotool socat`, gets the stripped `voxl` binary.
- `start.sh`: the entrypoint. It starts `Xvfb :1 -screen 0 1280x800x24 -shmem`, openbox, then Chromium with `--user-data-dir=/workspace/browser-profile --remote-debugging-port=9222` plus `$CHROME_FLAGS`, then socat (CDP 9222 → 0.0.0.0:9223), then `voxl --addr=0.0.0.0 --port=6901 --audio-enabled=false --encoder-threads=2 --convert-threads=2 --max-kbps=8000`. On SIGTERM it sends SIGTERM to Chromium and waits up to 5 s.
- `run.sh`: `docker run --rm -d --name voxl-spike -p 127.0.0.1:6901:6901 -p 127.0.0.1:9223:9223 -e VOXL_PASSWORD=… -v $D/workspace:/workspace --shm-size=1g voxl-spike:arm64`. It ran with `--rm` only and no restart policy. `/workspace` was a host bind mount.
- `login.sh` and `check.sh`: agent-browser over CDP (`agent-browser --session … --cdp 9223`) logs in to https://the-internet.herokuapp.com/login with the published demo credentials, or opens `/secure` and reports where it landed.
- `cdp-close.py`: sends `Browser.close` over the CDP WebSocket (`uv run --with websockets python -I cdp-close.py`).
- `voxl-help.txt` holds the full `voxl --help` output. `build-arm64.log` and `build-amd64.log` are the two build logs.

Builds:

```sh
# From the repository's root: fetch Voxl at the tag, and give the build its source in the spike's directory.
git clone --depth 1 --branch v0.4.0 https://github.com/tembo/voxl /tmp/voxl
git -C /tmp/voxl archive --format=tar.gz -o "$PWD/docs/research/voxl-spike/voxl-src.tar.gz" v0.4.0
cd docs/research/voxl-spike
docker build -t voxl-spike:arm64 .
docker build --platform linux/amd64 -t voxl-spike:amd64 .   # OrbStack's Rosetta/QEMU
```

## Voxl facts (step 1)

- **License.** Voxl's own code is MIT. It links x264, which is GPL-2.0, so "a voxl binary, and anything that bundles one, is distributed under the GPL" (README FAQ). Running it on our own infrastructure is not distribution. Publishing the image would be.
- **Releases.** GitHub releases carry only the source crate (`voxl-server-0.4.0.crate`), with no prebuilt Linux binaries, so it is built from source. It needs Rust 1.86 or newer (`rust-version` in Cargo.toml). Debian trixie's apt `rustc` is older, so I used the `rust:1-slim-trixie` image. The release cadence is fast: 0.3.2 → 0.4.0 in 17 days.
- **Cargo features.** `default = ["pulseaudio"]`. `--no-default-features` drops PulseAudio and desktop audio. The binary is 5.1 MB stripped and links x264, libyuv, opus and libxcb from the system.
- **What it binds.** Everything is on one port (default `0.0.0.0:6901`): the viewer page, the H.264-over-WebSocket stream, input, clipboard, the file panel, and the agent APIs `GET /screenshot` (PNG), `/record` (MP4 of the stream with no re-encode) and `/wait` (returns when the screen settles or changes, driven by XDamage). `/healthz` needs no login.
- **Auth.** Without a password, it makes one up and prints a sign-in link. You set one with `--basic-auth-password` or `VOXL_PASSWORD`. There are three ways in: the link `http://host:6901/?token=<pw>`, which also works as an iframe `src`; the browser's Basic-auth prompt; or `Authorization: Bearer <pw>` / `curl -u :<pw>`. `--enable-basic-auth=false` turns the login off for use behind a proxy that does its own auth; voxl-env runs it that way behind Tailscale.
- **Host and origin checks.** Voxl answers only for IP literals and `localhost` unless a name is listed in `--allowed-hosts`, and it accepts only its own page unless a site is listed in `--allowed-origins`. Verified: `Host: bot.example.com` → 403 with "start voxl with --allowed-hosts=bot.example.com". `Host: container`, which is what the Cloudflare WebSocket example forwards, also → 403. No password → 401. A foreign `Origin` → 403.
- **Client.** The client is a plain web page that decodes with WebCodecs. Browsers allow WebCodecs only on HTTPS pages or localhost, so a remote viewer needs TLS. `--tls`/`--tls-cert` give it TLS, as would a Worker in front.
- **Inputs.** Mouse, keyboard, touch, clipboard (`--enable-clipboard`, default on), file upload and download (`--file-transfers`, `--files-root`), `--read-only` viewers, and dynamic resolution (`--enable-resize`).
- **The owner's voxl-env.** voxl-env (https://github.com/0x7067/voxl-env) uses the same pattern. Its systemd units run Xvfb `-shmem -nolisten tcp`, Chromium with `--user-data-dir`, `--password-store=basic` and `--disable-dev-shm-usage`, and voxl on loopback with `--enable-basic-auth=false --allowed-hosts=<tailnet name>` behind Tailscale Serve HTTPS. Its browser unit's `ExecStop` closes each Chromium window with `xdotool … key ctrl+shift+w` before the stop, with the comment "Closing each window lets Chrome flush cookies; SIGTERM does not." My persistence results agree with that comment.

## Measurements (step 3)

All numbers are from arm64 native runs unless marked otherwise.

| Metric                                      | Value                                                                                                                                                                                              |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image size                                  | 1.33 GB unpacked, 358 MB compressed (the amd64 image is also 358 MB compressed and 1.31 GB unpacked). Chromium and its libraries are the 856 MB apt layer; voxl adds 5.1 MB.                       |
| Build time                                  | arm64: `cargo build` 42 s, whole image about 2.5 min from cold. amd64 under emulation: `cargo build` 2 min 49 s, whole build 229 s.                                                                |
| Cold start to first frame                   | 1.76 s from `docker run` to the first `/screenshot` PNG (1280x800). CDP answered `/json/version` at 2.10 s. On a restart with the same profile: 1.35 s to a frame and 2.05 s to CDP.               |
| amd64 cold start (emulated)                 | 6.45 s to a frame and 8.56 s to CDP under Rosetta on arm64. This only shows that the amd64 image runs; it is not a speed figure for real amd64 hardware.                                           |
| Idle, no viewer, page open                  | 0.02–0.6 % CPU (one 6 % spike in six samples), 351 MiB (`docker stats`). The largest process is Chromium's browser process at 190 MB RSS. Voxl is 33 MB, Xvfb 20 MB, openbox 8 MB.                 |
| Idle, viewer connected, still screen        | 0.06–1.05 % CPU, 407–410 MiB. Voxl sends nothing when nothing changes, because XDamage drives it.                                                                                                  |
| Busy: full-screen CSS animation at 1280x800 | 137–154 % CPU in total. Chromium's renderer took about 111–122 % (software rendering, `--disable-gpu`). Voxl took 21.6 % of one core encoding at 60 fps with one viewer, and 0.3 % with no viewer. |

Voxl's cost is close to zero without a viewer and a fifth of a core while someone watches a fully animated screen. Most of the CPU goes to Chromium's software rendering of busy pages.

## Agent and person on the same browser (step 4)

1. `agent-browser --session voxl-spike-agent --cdp 9223 open https://the-internet.herokuapp.com/login`. CDP `/json/list` showed the page inside the container's Chromium. Evidence: `voxl-spike/evidence/a1-login-page-in-container.png`, taken by voxl `/screenshot`.
2. The agent ran `fill @e8 tomsmith` over CDP.
3. In an isolated agent-browser session on the Mac (`--session voxl-spike-viewer`), I opened `http://localhost:6901/?token=…`. The viewer rendered the remote screen with the agent's username already in the field: `voxl-spike/evidence/b1-viewer-frames.png`.
4. Through the viewer only (mouse move/down/up plus `keyboard type` on the viewer page), I clicked the password field and typed `SuperSecretPassword!` (`voxl-spike/evidence/b2-viewer-typed-password.png`), then clicked Login.
5. The viewer showed "You logged into a secure area!" (`voxl-spike/evidence/b3-viewer-logged-in.png`), and the CDP side confirmed `get url` = `/secure` and the flash text.
6. Chromium's own "Save password?" bubble appeared at this point. It is browser UI, not page DOM, so a CDP snapshot cannot see it; a person can, and I dismissed it through the viewer (`voxl-spike/evidence/b4-viewer-dismissed-chrome-dialog.png`). This is a real difference from page-only live views.
7. `voxl-spike/evidence/b5-viewer-animation-stats.png` is the viewer with the `?stats` overlay during the animation test.

One finding for the agent side: in a headful Chromium, clicks sent over CDP to a background tab did nothing, and the login silently stayed on `/login`. The agent has to work in the foreground tab (`tab new`, or `Page.bringToFront`), which also means the person watching sees what the agent does.

## Persistence across stops (step 5)

Test setup: `/workspace` was a host bind mount holding `browser-profile/`. Each case started from a clean cookie store (I deleted `Default/Cookies*` and `Default/Sessions` while the container was stopped), then logged in over CDP, stopped the container one way, started a new container on the same directory and opened `/secure`.

| Case | Chromium setting                    | Stop method                                             | Logged in after restart?                                                                                                                               |
| ---- | ----------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | default profile                     | `docker stop` minutes after login                       | No. The persistent cookies survived, but the `rack.session` session cookie was dropped at startup (`voxl-spike/evidence/c1-restart-plain-secure.png`). |
| 1    | `--restore-last-session` flag only  | `docker stop`                                           | No. The flag restores tabs, not session cookies (`voxl-spike/evidence/c2-restart-restore-session-secure.png`).                                         |
| 2    | pref `session.restore_on_startup=1` | `docker stop` (SIGTERM) 35 s after login                | **Yes**                                                                                                                                                |
| 3    | pref on                             | `docker stop` (SIGTERM) about 1 s after login           | No                                                                                                                                                     |
| 4    | pref on                             | `docker kill` (SIGKILL) 40 s after login                | **Yes**                                                                                                                                                |
| 5    | pref on                             | `docker kill` (SIGKILL) 2 s after login                 | No                                                                                                                                                     |
| 6    | pref on                             | CDP `Browser.close` 1 s after login, then `docker stop` | **Yes** (`voxl-spike/evidence/c3-restart-restore-pref-secure.png`, `voxl-spike/evidence/c4-after-restart-still-logged-in.png`)                         |

From this I conclude:

- Chromium commits cookie changes to SQLite on a timer of about 30 s. A clean `Browser.close` writes them at once, and a signal does not.
- The dependable stop sequence is: CDP `Browser.close`, wait for the process to exit, then save the profile, then stop the container.
- Session restore also reopens the last tabs, which pile up across restarts unless the start page is managed.
- The whole profile was 100 MB after these tests, mostly Chromium component downloads (`component_crx_cache` 46 MB, `WasmTtsEngine` 23 MB). `Default/`, which holds the cookies, logins, local storage and preferences, was 5.7 MB. A tarball without the caches was 24 MB.

The difference from production matters here. This test used a plain bind mount, a real POSIX disk. The Linux sandbox's `/workspace` is `@cloudflare/computer`'s FUSE filesystem, which its README describes as "held in memory" in the container and synced to Durable Object SQLite across a capnweb WebSocket, with push and pull around commands. I did not test Chromium's profile on that FUSE mount (UNVERIFIED). Three problems are likely:

- Chromium keeps SQLite databases open with locks and journal files and writes to them continuously.
- Nothing triggers a sync when Chromium writes in the background, between commands.
- The profile's cache churn would fill the in-memory filesystem and the sync.

I would not put a live profile there. Keep the profile on the container's local disk and save it explicitly (see the recommendation).

## Cloudflare feasibility (step 6, desk research)

- **Architecture and instance size.** Containers run linux/amd64 images in a Firecracker microVM ([lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/)). The amd64 image built and ran here, under emulation. The instance sizes are lite (1/16 vCPU, 256 MiB), basic (1/4 vCPU, 1 GiB), standard-1 (1/2 vCPU, 4 GiB, 8 GB disk), standard-2 (1 vCPU, 6 GiB, 12 GB), standard-3 (2 vCPU, 8 GiB) and standard-4 (4 vCPU, 12 GiB, 20 GB), and custom sizes are allowed with the `durable_object` policy ([limits](https://developers.cloudflare.com/containers/platform/limits/)). The measured 350–410 MiB idle and 1–1.5 cores on busy pages fit standard-1 for light use and standard-2 for comfort. basic's 1/4 vCPU would stutter on animated pages (UNVERIFIED). The image (1.3 GB unpacked) is far under the disk-sized image limit.
- **Reaching the viewer and CDP through the Durable Object.** `ctx.container.getTcpPort(port)` returns a `Fetcher` for HTTP, plus `.connect()` for raw TCP ([DO Container API](https://developers.cloudflare.com/containers/api/durable-object-container/)). `@cloudflare/computer` 0.11.1's `fetchPort(port, …)` is exactly `this.#container.getTcpPort(port).fetch(input, init)`, and `port(port)` returns the same Fetcher (`node_modules/@cloudflare/computer/dist/backends/container/index.js`, lines 804–811). The repo's `LinuxSandbox` already extends `withWorkspaceContainer`, so it has `getWorkspaceContainer().fetchPort(…)` available.
- **WebSocket upgrades.** Cloudflare's "WebSocket to container" example forwards a WebSocket upgrade from the Worker to the DO's `fetch()` to `ctx.container.getTcpPort(8080).fetch(forwarded)`, and says to "Return the port response directly to preserve the WebSocket upgrade" ([example](https://developers.cloudflare.com/containers/examples/websocket/)). Voxl's stream is one WebSocket on the same port as its page, so this path fits it. That example rewrites the Host to `container`, so voxl needs `--allowed-hosts=container`, or the DO can keep the public host and voxl can list it. Not run against a deployed Worker (UNVERIFIED). The same path serves CDP: Chromium's DevTools WebSocket on 9222, exposed on 0.0.0.0 through socat or `--remote-debugging-address`, also UNVERIFIED on Cloudflare. computerd's own sync is not evidence for this: it dials out to the DO's egress endpoint rather than accepting an inbound upgrade.
- **Idle and stop rules.**
  - `setInactivityTimeout(ms)` keeps the container alive after its DO goes inactive, up to 6 hours ([API](https://developers.cloudflare.com/containers/api/durable-object-container/)).
  - The WebSocket example notes that "An open WebSocket can keep the Durable Object active", so a connected viewer keeps the computer up.
  - When the platform stops a container, it sends SIGTERM, waits up to 15 minutes and then sends SIGKILL ([lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/)).
  - `destroy()` "stops the container immediately, without a graceful shutdown period". The repo's idle stop calls `this.ctx.container?.destroy(reason)` (`src/sandbox/linux.ts`, line 104), which would lose any cookies changed in the previous 30 s. A browser computer has to run `Browser.close` and save the profile before it calls `destroy()`, or use `signal(15)` with a handler.
  - After a stop, a restart can land in a different location ([lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/)), so the browser's IP and region can change between sessions. That can trigger "new device" challenges on some sites (UNVERIFIED).
- **Persistence.** "All disk is ephemeral by default", so each start uses a fresh disk from the image. There are two documented ways to keep state ([lifecycle](https://developers.cloudflare.com/containers/concepts/architecture/)):
  - **Snapshots.** `snapshotContainer()` captures the writable root filesystem, and `start({ containerSnapshot })` restores it. Snapshots are immutable, capped at 20 GB, kept for 30 days (refreshed by each restore), in public beta and free during the beta, and cannot be listed or deleted ([snapshots](https://developers.cloudflare.com/containers/guides/snapshots/), [limits](https://developers.cloudflare.com/containers/platform/limits/), [pricing](https://developers.cloudflare.com/containers/platform/pricing/)).
  - **FUSE to R2**, or the `@cloudflare/computer` workspace.
- **Cost.**
  - Containers bill provisioned memory at $0.0000025/GiB-s, disk at $0.00000007/GB-s, and CPU for active use only at $0.00002/vCPU-s ([pricing](https://developers.cloudflare.com/containers/platform/pricing/)). For standard-1 running idle (4 GiB, 8 GB disk, about 0.5 % CPU), that is about $0.036 + $0.002 + $0.0004 ≈ **$0.038 per hour**, about $28 per month always on, before the Workers Paid inclusions. For the current Linux sandbox's standard-4 (12 GiB, 20 GB), it is about $0.113 per hour.
  - Browser Run costs $0.09 per browser-hour after 10 hours, plus $2 per concurrent browser above 10, averaged monthly ([Browser Run pricing](https://developers.cloudflare.com/browser-run/pricing/)).
- **Other things to watch.**
  - Xvfb's `-shmem` zero-copy capture needs SysV shared memory, and voxl falls back to `GetImage` without it. I don't know the `/dev/shm` and IPC limits inside a Cloudflare container (UNVERIFIED).
  - I ran Chromium as root with `--no-sandbox`. Production should run it as a non-root user with its sandbox on, and I don't know whether the Firecracker guest allows the user namespaces it needs (UNVERIFIED).
  - Debian's Chromium is 156.0.8078.79, and agent-browser warned that it trails stable 158 by 507 CVEs. On amd64, Google Chrome stable or Chrome for Testing would be the better source.

## Comparison

|                      | Voxl in a container (this spike)                                                                                                                                                     | Browser Run with `liveView()`                                                                                                                                                                                          | Headless Chromium in the existing Linux sandbox                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Watch live           | Yes, the whole X screen including browser UI such as the password bubble and permission prompts, H.264 at up to 60 fps (measured)                                                    | Yes: hosted `live.browser.run` UI in `tab`, `full` or `devtools` mode; links expire 1–60 min after minting; read-only links supported ([Live View](https://developers.cloudflare.com/browser-run/features/live-view/)) | No live view; screenshots and recordings only (agent-browser)                                    |
| Take over input      | Yes: mouse, keyboard, touch, clipboard, file transfer (mouse and keyboard measured; clipboard and files UNVERIFIED)                                                                  | Yes, through Live View (Human in the Loop)                                                                                                                                                                             | No                                                                                               |
| CDP for the agent    | Yes, same Chromium on 9222 (measured with agent-browser `--cdp`); the agent must use the foreground tab                                                                              | Yes, native: Browser Sessions over CDP, Puppeteer or Playwright                                                                                                                                                        | Yes, agent-browser inside the container                                                          |
| Logins survive stops | Yes, with `restore_on_startup=1`, a clean `Browser.close` and a saved profile (measured on a bind mount); on Cloudflare it needs a snapshot or tarball save and restore (UNVERIFIED) | Only while the remote session lives (default 10 min idle per the earlier research); I found no persistent-profile feature in the pages I read                                                                          | Only `/workspace` persists, over FUSE; a live profile there is UNVERIFIED and risky (see step 5) |
| Idle cost            | About $0.038/h on standard-1 while running; $0 when stopped                                                                                                                          | $0.09 per browser-hour while a session is open, plus concurrency                                                                                                                                                       | About $0.113/h on standard-4 while running                                                       |
| Start time           | 1.8 s to first frame and 2.1 s to CDP once the image is local (measured); Cloudflare cold start "often 1–3 s" plus profile restore (UNVERIFIED)                                      | UNVERIFIED (not measured)                                                                                                                                                                                              | UNVERIFIED for the 10 GB image; container cold start plus FUSE mount                             |
| Runs on Cloudflare   | Yes on paper: amd64 image, `getTcpPort` with WebSocket upgrade (documented, not deployed)                                                                                            | Yes, managed                                                                                                                                                                                                           | Yes, already deployed                                                                            |
| Complexity           | Medium: our own image, DO routing for the viewer and CDP, a stop hook, profile save and restore, Chromium updates; voxl is pre-1.0, moves fast and is GPL via x264                   | Low: managed browser, no image                                                                                                                                                                                         | Low today, but it has no watch or takeover, so it does not meet the goal                         |

## Recommendation for the bot computer's browser half

Use **Voxl in its own container**, one per workspace: a small "browser computer" Durable Object next to Nimbus. Don't put it inside the Linux sandbox image.

1. **Image.** Use this spike's image, about 360 MB compressed, with Chrome stable or Chrome for Testing on amd64 instead of Debian's Chromium. Run Chromium as a non-root user, with `session.restore_on_startup=1` preset in the profile's `Default/Preferences`. Size it standard-1, or standard-2 if busy pages stutter.
2. **Viewer.** Route a Worker path such as `/w/<workspace>/computer/*` to the DO's `fetch`, then to `getTcpPort(6901).fetch` with the upgrade returned as is. Run voxl with `--enable-basic-auth=false` behind the app's own sign-in, and set `--allowed-hosts` to match the Host the DO forwards. The page is HTTPS through the Worker, so WebCodecs works. "Take over" means showing that page, or iframing it. "Hand back" can switch the viewer to `--read-only`, or simply close it.
3. **Agent.** The agent calls CDP through the DO (`getTcpPort(9222)`) and keeps its work in the foreground tab, so the person watching sees it. Voxl's `/screenshot` and `/wait` give the agent cheap visual checks.
4. **Persistence.** Keep the profile on local disk. On every stop (the idle alarm, a deploy, `destroy`), first send CDP `Browser.close`, wait for Chromium to exit, then save the profile. For the save, either tar `Default/` and the `Local State` file, without the caches (a few MB), into DO SQLite or R2, or take a `snapshotContainer()` (beta, 30-day TTL). Restore it before Chromium starts. Also checkpoint after each human takeover ends, so a crash doesn't lose a fresh sign-in.
5. **Keep Browser Run** as a fallback for one-off, stateless browsing, where its managed Live View is enough.

Open risks, each UNVERIFIED until a deploy:

- the Host-rewrite and WebSocket path through a deployed DO;
- `/dev/shm`, IPC and sandbox support in Firecracker guests;
- login challenges caused by a changing egress IP after restarts;
- passkeys. The person's passkey lives on their own device, a remote screen cannot forward WebAuthn to it, and the container has no platform authenticator. SSO, passwords, TOTP and CAPTCHAs work through a takeover; passkey-only sign-ins likely do not.

## Cleanup

Both spike containers have stopped (`--rm`), and the images `voxl-spike:arm64` and `voxl-spike:amd64` are removed. I removed the build-cache entries from these builds; one shared 42 MB `docker/dockerfile:1` frontend entry remains because other builds use it. The test profile (`voxl-spike/workspace/`) is deleted, and the agent-browser sessions are closed. The build files, scripts, logs and `voxl-spike/evidence/*.png` remain in the spike folder.
