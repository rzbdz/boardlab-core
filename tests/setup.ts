/**
 * The tests are a person at a machine, not the agent that happens to be running them: a holder an agent session would
 * not be allowed to name (`--as user:alice`, a script's own name) must work here as it works in a human's shell. So
 * the markers an agent leaves in its environment are cleared before any test, and codex's installation id (read from
 * its home when no session id is given) is pointed at an empty directory. A test that is about an agent sets what it
 * needs itself.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const key of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_SESSION_ID', 'CODEX_HOME',
  'COPILOT_SESSION_ID', 'COPILOT_AGENT_SESSION_ID', 'COPILOT_HOME', 'AI_AGENT']) delete process.env[key]
process.env.CODEX_HOME = join(mkdtempSync(join(tmpdir(), 'boardlab-test-no-agent-')), 'none')
