# syntax=docker/dockerfile:1
FROM ghcr.io/cloudflare/computer-computerd-linux-x64:0.11.1 AS computerd
FROM jdxcode/mise:2026.11.7 AS mise
FROM debian:trixie-slim

# Commands run with a minimal environment (PATH, HOME, ...), so every tool lives in root's default locations.
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 HOME=/root \
    PATH=/root/.local/share/mise/shims:/root/.cargo/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
      fuse3 libfuse2t64 ca-certificates curl git git-lfs openssh-client \
      build-essential pkg-config libssl-dev zlib1g-dev libffi-dev libatomic1 \
      unzip xz-utils zstd jq ripgrep procps less \
    && rm -rf /var/lib/apt/lists/*

# What a worker proves its change with: a browser for screenshots, ffmpeg for video, and gh to attach both to the
# pull request. gh comes from GitHub's own repository: `--attach` needs a recent one.
RUN mkdir -p -m 755 /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
         -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
         > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends \
         gh chromium ffmpeg fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

# git asks gh for credentials, and gh reads GH_TOKEN: the worker's `git push` works without the token in any remote URL.
RUN git config --system credential.https://github.com.helper '!gh auth git-credential'

COPY --from=mise /usr/local/bin/mise /usr/local/bin/mise

RUN mkdir -p /root/.config/mise && cat > /root/.config/mise/config.toml <<'TOML'
[settings]
idiomatic_version_file_enable_tools = ["node", "python", "go", "rust", "ruby", "java", "pnpm", "yarn", "bun"]
trusted_config_paths = ["/workspace"]

[tools]
node = "24"
python = "3.13"
go = "latest"
uv = "latest"
pnpm = "latest"
bun = "latest"
TOML

RUN mise install && mise install node@22 python@3.12 && mise reshim

# One command drives the installed Chromium for a screenshot or a video: open, wait, click, capture.
RUN npm install -g agent-browser@0.43.0 && mise reshim
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium AGENT_BROWSER_NO_VERSION_CHECK=1

# This repository's own web app builds with Exact, whose setup (Rust nightly, wasm tools) takes many minutes and fails
# inside the mounted workspace. The image carries the checkout app/EXACT_COMMIT pins, set up, and scripts/exact-setup.mjs
# uses it through EXACT. test/sandbox-image.test.ts keeps this commit equal to app/EXACT_COMMIT.
ARG EXACT_COMMIT=c9019c14f8144c134ccaa8abe0714511dd45a943
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none \
    && git init --quiet /opt/exact && cd /opt/exact \
    && git remote add origin https://github.com/expo/exact \
    && git fetch --quiet --depth 1 origin "$EXACT_COMMIT" \
    && git -c advice.detachedHead=false checkout --quiet FETCH_HEAD \
    && EXACT_FEEDBACK=0 bun scripts/exact.mjs setup
# A build without debug information keeps Exact's build directory near 1 GB where it would take 5 GB of the disk.
ENV EXACT=/opt/exact CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
# computerd gives a worker's command PATH, HOME and the variables named COMPUTER_VAR_<name> (as <name>): the settings
# above reach this build and docker exec, and these copies reach the commands a worker runs.
ENV COMPUTER_VAR_AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium COMPUTER_VAR_AGENT_BROWSER_NO_VERSION_CHECK=1 \
    COMPUTER_VAR_EXACT=/opt/exact COMPUTER_VAR_CARGO_PROFILE_DEV_DEBUG=0 COMPUTER_VAR_CARGO_INCREMENTAL=0

COPY --from=computerd /usr/local/bin/computerd /usr/local/bin/computerd
ENV PORT=8080 MOUNT_POINT=/workspace FUSE_MOUNT=auto EXEC_SHELL=/bin/bash
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/computerd"]
