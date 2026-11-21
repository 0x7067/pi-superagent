# syntax=docker/dockerfile:1
# The workspace's browser (src/sandbox/browser.ts, ADR 0001): an X screen with Google Chrome, which the bots drive
# through agent-browser over CDP, and Voxl, which streams the same screen to a person who watches or takes over.
# Voxl links x264 (GPL-2.0): this image runs on our own infrastructure and is never published. Cloudflare's private
# registry is the only place it is pushed (scripts/pin-sandbox-image.mjs).

# Voxl has no prebuilt Linux release: build it from its tagged source, without PulseAudio.
FROM rust:1-slim-trixie AS voxl
RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config clang libclang-dev libx264-dev libyuv-dev libopus-dev libxcb1-dev esbuild \
    && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:662d113c6f42ffd46230d13d98de23d68e202cfb88b0a8cf2d0693c4268892c4 \
    https://github.com/tembo/voxl/archive/refs/tags/v0.4.0.tar.gz /voxl.tar.gz
RUN mkdir /src && tar -xzf /voxl.tar.gz -C /src --strip-components=1 \
    && cd /src && cargo build --release --locked --no-default-features \
    && install -s target/release/voxl /usr/local/bin/voxl

FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb openbox fonts-liberation fonts-noto-color-emoji ca-certificates curl procps \
      libx264-164 libyuv0 libopus0 \
    && curl -fsSLo /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y --no-install-recommends /tmp/chrome.deb \
    && rm -rf /tmp/chrome.deb /var/lib/apt/lists/*
# agent-browser drives Chrome for the bots (Apache-2.0); websocat sends the one CDP command that closes Chrome cleanly.
ADD --checksum=sha256:aa00b14ee8294edfeb1bc01bc6418cf4b7e50d75b046a9ab497c10384207383f \
    https://registry.npmjs.org/@agent-browser/cli-linux-x64-gnu/-/cli-linux-x64-gnu-0.43.0.tgz /tmp/agent-browser.tgz
ADD --checksum=sha256:cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84 --chmod=755 \
    https://github.com/vi/websocat/releases/download/v1.14.2/websocat.x86_64-unknown-linux-musl /usr/local/bin/websocat
RUN tar -xzf /tmp/agent-browser.tgz -C /tmp package/bin/agent-browser \
    && install /tmp/package/bin/agent-browser /usr/local/bin/agent-browser && rm -rf /tmp/package /tmp/agent-browser.tgz \
    && useradd --create-home --shell /usr/sbin/nologin browser
COPY --from=voxl /usr/local/bin/voxl /usr/local/bin/voxl
COPY policies.json /etc/opt/chrome/policies/managed/policies.json
COPY start.sh browser /usr/local/bin/
EXPOSE 6901 9223
ENTRYPOINT ["/usr/local/bin/start.sh"]
