#!/usr/bin/env bash
# Points ripgrep at .claude/ripgreprc for every shell command of the session,
# unless the checked-out branch doesn't have that file.
root="$CLAUDE_PROJECT_DIR"
command -v cygpath > /dev/null && root="$(cygpath -m "$root")"
[ -n "$CLAUDE_ENV_FILE" ] || exit 0
cat >> "$CLAUDE_ENV_FILE" << EOF
config='$root/.claude/ripgreprc'
if [ -f "\$config" ]; then export RIPGREP_CONFIG_PATH="\$config"; else unset RIPGREP_CONFIG_PATH; fi
unset config
EOF
