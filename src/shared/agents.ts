/**
 * Where an agent's skills live on a machine: the directories a `boardlab` command installs a skill into, and what to
 * say when there is no agent. In `shared` because a module's own command asks the same question, and the SDK hands it out.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface AgentSkills { agent: string, home: string, skills: string }
export interface AgentSkillDestination extends AgentSkills { directory: string }

const AGENTS: AgentSkills[] = [
  { agent: 'Claude Code', home: '.claude', skills: '.claude/skills' },
  { agent: 'codex', home: '.codex', skills: '.codex/skills' },
  { agent: 'opencode', home: '.config/opencode', skills: '.config/opencode/skill' },
  { agent: 'hermes', home: '.hermes', skills: '.hermes/skills/embedded' },
]

export function installedAgentSkills(home: string): AgentSkillDestination[] {
  return AGENTS.filter(item => existsSync(join(home, item.home))).map(item => ({ ...item, directory: join(home, item.skills) }))
}

/**
 * The agent this process runs in, as the environment names it: the holder kind its name is made with (`claude`,
 * `codex`…), and the id of the session it is in — the same id across a resume or a compaction of that session, which
 * is what makes the same agent's lock recognisable later. An agent that shows neither has no identity here: the
 * caller then asks for one rather than inventing one.
 *
 * Claude Code: `CLAUDECODE=1` and `CLAUDE_CODE_SESSION_ID`.
 * codex: the session id in `CODEX_SESSION_ID`, else its own installation id in `CODEX_HOME` (or `~/.codex`). The
 * installation id is not per session — it is one name for this machine's codex, which is what a session that cannot
 * name itself should use rather than a fresh one.
 * Copilot CLI: `COPILOT_SESSION_ID`, else `COPILOT_AGENT_SESSION_ID`. Only these: a `COPILOT_HOME` alone is a
 * setting a person can export, not a sign that copilot is running.
 */
export interface AgentIdentity { kind: string, session: string }

const SESSION = /^[^\s]{1,120}$/

export function agentIdentity(env: NodeJS.ProcessEnv = process.env): AgentIdentity | null {
  if (env.CLAUDECODE === '1' && SESSION.test(env.CLAUDE_CODE_SESSION_ID ?? '')) return { kind: 'claude', session: env.CLAUDE_CODE_SESSION_ID! }
  const codex = env.CODEX_SESSION_ID ?? installationId(env.CODEX_HOME ?? join(homedir(), '.codex'))
  if (SESSION.test(codex)) return { kind: 'codex', session: codex }
  const copilot = env.COPILOT_SESSION_ID ?? env.COPILOT_AGENT_SESSION_ID
  if (SESSION.test(copilot ?? '')) return { kind: 'copilot', session: copilot! }
  return null
}

/** The id a tool wrote for itself at install time (codex's `installation_id`), read as it is; '' when there is none. */
function installationId(directory: string): string {
  try { return readFileSync(join(directory, 'installation_id'), 'utf8').trim() } catch { return '' }
}

/** The env naming it, for the message that asks an agent to run again where it does: `CLAUDECODE=1 boardlab …`, say. */
export function identityHint(): string {
  return 'claude（CLAUDECODE=1、CLAUDE_CODE_SESSION_ID）、codex（CODEX_SESSION_ID）或 copilot（COPILOT_SESSION_ID）'
}

export function noAgentsMessage(instruction: string): string {
  return `这台机器上没找到 agent（${AGENTS.map(item => `~/${item.home}`).join('、')} 都不存在）；${instruction}`
}
