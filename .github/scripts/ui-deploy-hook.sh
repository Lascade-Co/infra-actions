#!/usr/bin/env bash
# Asks Cloudflare Workers Builds to rebuild the Infra UI, so it picks up the fresh snapshot.
#
#   ui-deploy-hook.sh
#
# Needs UI_DEPLOY_HOOK (the Workers Builds deploy hook URL, a secret). Never fails: an unset
# hook is a no-op, and a failed request is a warning. The URL is never printed, and tracing
# stays off: curl's stderr goes to /dev/null (on a malformed URL curl echoes it), and
# -o /dev/null drops the response body; the warning line is the only failure output.
set -uo pipefail

if [ -z "${UI_DEPLOY_HOOK:-}" ]; then
  echo "::notice::No UI deploy hook set: the Infra UI is not rebuilt."
  exit 0
fi

if curl -fsS -X POST --max-time 20 -o /dev/null "$UI_DEPLOY_HOOK" 2>/dev/null; then
  echo "Infra UI rebuild requested."
else
  echo "::warning::The Infra UI rebuild could not be requested."
fi
exit 0
