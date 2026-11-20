# The image CI's jobs run in (the runner-up pool `denguinho-ci`): GitHub's runner image with this repository's
# toolchain and caches already in it, so a job spends its time on the work instead of on setup. ci/runner/build.sh
# builds it from main on the runner machine; see README.md's "CI" section.
#
# Layers go from what changes least to what changes most, so a rebuild for a new commit on main redoes only the last.
# What is baked is only a head start: a job whose lockfile or Exact pin moved on fetches what is new itself.
FROM ghcr.io/actions/actions-runner:2.338.1

ARG NODE_VERSION=24.22.3
ARG PNPM_VERSION=11.15.1
ARG BUN_VERSION=1.4.4
ARG PLAYWRIGHT_VERSION=1.65.1

USER root
# Exact's setup needs a C toolchain and rustup; the Chromium it downloads needs Playwright's system libraries. Node's
# build is the machine's own: runner machines are x86-64 (the server) and arm64 (Studio's ci VM).
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential pkg-config libssl-dev curl ca-certificates xz-utils unzip \
 && node_arch=$(dpkg --print-architecture | sed 's/^amd64$/x64/') \
 && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" \
    | tar -xJ -C /usr/local --strip-components=1 --exclude='*.md' --exclude=LICENSE \
 && npm install -g "pnpm@${PNPM_VERSION}" \
 && npx --yes "playwright@${PLAYWRIGHT_VERSION}" install-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

USER runner
ENV PATH=/home/runner/.cargo/bin:/home/runner/.bun/bin:$PATH
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none --no-modify-path \
 && curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}"

# Exact at the pinned commit, with the Rust toolchain, wasm tools and Chromium its setup installs, in ~/ci/.exact. A
# job offers it as EXACT_CACHE and otherwise sets Exact up itself. Every build
# uses it at this one path, so cargo's build state, which records absolute paths, stays valid.
WORKDIR /home/runner/ci
COPY --chown=runner:runner sandbox/EXACT_COMMIT sandbox/EXACT_LEGACY_COMMIT ./sandbox/
COPY --chown=runner:runner sandbox/exact-setup.mjs sandbox/exact-setup.mjs
RUN node sandbox/exact-setup.mjs .exact

# The packages the lockfile names, in pnpm's store. The warm-up below runs at the path a CI job checks out to: the
# fixture's port and some build state follow the checkout's path, so a job finds them warm. actions/checkout replaces
# the directory, which holds no .git.
WORKDIR /home/runner/_work/pi-superagent/pi-superagent
# pnpm applies the patches pnpm-workspace.yaml names as it fetches, so they come with the lockfile.
COPY --chown=runner:runner package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=runner:runner patches ./patches
RUN pnpm fetch --frozen-lockfile

# main's web app built as ci.yml's app-build job builds it, and one of its tests run, which fills Exact's build caches
# (~/ci/.exact/target, ~/.cache/exact) for both, the test runner included. Incremental state is large and cargo
# rebuilds what changed without it.
COPY --chown=runner:runner . .
RUN export EXACT=/home/runner/ci/.exact \
 && pnpm install --frozen-lockfile --offline \
 && AGENT_URL=https://pi-superagent.pedroguimaraes.workers.dev pnpm app:build \
 && pnpm app:test reload.test.contract \
 && rm -rf /home/runner/ci/.exact/target/debug/incremental /home/runner/_work

WORKDIR /home/runner
