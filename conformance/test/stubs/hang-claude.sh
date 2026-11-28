#!/bin/sh
# A claude CLI that hangs and ignores SIGTERM (H5 mechanics without a model).
STUB_MODE=hang exec node "$(dirname "$0")/../../../packages/harness/test/stubs/fake-claude.mjs" "$@"
