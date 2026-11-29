# Basset sandbox image for fix and revise, and for their setup phase. The core clones the target
# repo into the mounted workdir and runs fix.repo.workdir_setup there first (registry-only egress),
# then the agent (model API and Basset's MCP server only). Holds git, Node and Bun for the repo's
# own install and test commands; a repo with another toolchain needs an image built FROM this one.
# Run by harness/sandbox.ts: non-root, read-only root filesystem, writable workdir only,
# --cap-drop=ALL, no Docker socket, egress only through the role's proxy.
ARG BASE=node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
FROM ${BASE}
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --no-fund --no-audit @anthropic-ai/claude-code@2.1.332 @openai/codex@0.172.0 opencode-ai@1.19.6 @google/gemini-cli@0.71.1 bun@1.4.4 \
  && npm cache clean --force
# The checkout is bind-mounted from the host (another owner): let git work in it.
RUN git config --system --add safe.directory '*'
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin basset && mkdir -p /work && chown basset /work
USER basset
WORKDIR /work
