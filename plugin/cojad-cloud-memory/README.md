# cojad-cloud-memory

Claude Code plugin for the Claude Memory MCP server (claude-memory-mcp; e.g. https://memory.cojad.com/mcp or your own deployment).

- **SessionStart hook** (startup / resume / clear / compact): works out the session's memory scope
  (git remote `origin` repo name, else the git top-level folder name, else the cwd folder name) and
  the environment (`code-cloud` when `CLAUDE_CODE_REMOTE=true`, else `code-cli`), and adds a short
  context asking Claude to call `get_index` of the Claude Memory MCP server first with those values.
  No network calls, no token needed; any error exits 0 silently. Requires `node` on PATH.
  Set `CLAUDE_MEMORY_HOOK=off` to silence it.
- `/cojad-cloud-memory:consolidate [scope]` — run the `consolidate` tool for a scope.
- `/cojad-cloud-memory:import-local [scope]` — import this machine's native auto-memory files with `import_memory_files`.

Install (local CLI): `/plugin install cojad-cloud-memory --marketplace Cojad/claude-memory-mcp`
or `claude plugin install cojad-cloud-memory@cojad-memory` after `claude plugin marketplace add Cojad/claude-memory-mcp`.

Full install and verification steps (Traditional Chinese): `doc/PLUGIN.md` in the repository.
Tests: `node --test "plugin/cojad-cloud-memory/test/*.test.mjs"`.
