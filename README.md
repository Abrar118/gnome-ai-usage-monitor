# AI Usage Monitor (`ai-usage@abrar.dev`)

GNOME Shell extension (46 to 51) showing live Claude Code and Antigravity (`agy`) quota rings, reset countdowns, and running AI agent sessions in the top bar.

## Features

- **Claude & AGY quotas:** Circular Cairo ring gauges on the top bar and dark-glass progress bars with time-elapsed pace markers in the popover.
- **Configurable top-bar windows:** Pick `5h`, `weekly`, `both`, or `lowest` separately for Claude and AGY, plus `Remaining` vs `Used` and `Compact` vs `Detailed` modes.
- **Running Agents tracker:** Detects active `claude` (CLI, Zed, VS Code) and `agy` sessions with CPU, memory, uptime, and working directory.

## Install

```bash
./install.sh
```

On Wayland, log out and log back in once, then enable:

```bash
gnome-extensions enable ai-usage@abrar.dev
```

## Preferences & Tests

```bash
gnome-extensions prefs ai-usage@abrar.dev
node --test tests/model.test.mjs
```
