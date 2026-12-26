#!/usr/bin/env bash
# Points ripgrep at .claude/ripgreprc for every shell command of the session.
root="$CLAUDE_PROJECT_DIR"
command -v cygpath > /dev/null && root="$(cygpath -m "$root")"
[ -z "$CLAUDE_ENV_FILE" ] || echo "export RIPGREP_CONFIG_PATH='$root/.claude/ripgreprc'" >> "$CLAUDE_ENV_FILE"
