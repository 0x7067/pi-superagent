# syntax=docker/dockerfile:1
# Throwaway spike image: Xvfb + openbox + Chromium (CDP on 9222) + voxl 0.4.0 on one port.
FROM rust:1-slim-trixie AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
      pkg-config clang libclang-dev libx264-dev libyuv-dev libopus-dev libxcb1-dev esbuild \
    && rm -rf /var/lib/apt/lists/*
ARG TARGETARCH
WORKDIR /src
ADD voxl-src.tar.gz /src/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target,id=voxl-target-${TARGETARCH} \
    cargo build --release --locked --no-default-features \
    && cp target/release/voxl /usr/local/bin/voxl && strip /usr/local/bin/voxl

FROM debian:trixie-slim
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb openbox chromium fonts-liberation ca-certificates \
      libx264-164 libyuv0 libopus0 xdotool procps socat \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/voxl /usr/local/bin/voxl
COPY start.sh /usr/local/bin/start.sh
EXPOSE 6901 9223
ENTRYPOINT ["/usr/local/bin/start.sh"]
