# Basset sandbox image for verify: a clean clone at the PR head SHA (no model CLIs needed).
# Run by harness/sandbox.ts: non-root, read-only root filesystem, writable workdir only,
# --cap-drop=ALL, no Docker socket, egress only through the role's proxy.
ARG BASE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
FROM ${BASE}
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*
# verify runs code checks only; no harness CLI is installed.
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin basset && mkdir -p /work && chown basset /work
USER basset
WORKDIR /work
