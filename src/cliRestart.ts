/**
 * Restarts a `claude` running in a terminal on another account.
 *
 * A running `claude` reads CLAUDE_CONFIG_DIR only when it starts, so the session is exited once it
 * is idle and relaunched with `--resume <session>` (sessions are shared between accounts) and the
 * new CLAUDE_CONFIG_DIR. Pure Node, no `vscode` import: the terminal is passed in.
 */
import * as path from 'path';
import { isSessionId } from './cliIntegration';
import { sessionStatus } from './sessions';

export type ShellKind = 'posix' | 'fish' | 'pwsh' | 'cmd';

/** undefined = unknown shell: we do not type into it. */
export function shellKind(shell: string | undefined): ShellKind | undefined {
  const n = path.basename((shell ?? '').replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (['bash', 'zsh', 'sh', 'dash', 'ksh'].includes(n)) return 'posix';
  if (n === 'fish') return 'fish';
  if (n === 'pwsh' || n === 'powershell') return 'pwsh';
  if (n === 'cmd') return 'cmd';
  return undefined;
}

const posixQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const fishQuote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const pwshQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * One line that starts `claude --resume <id>` with CLAUDE_CONFIG_DIR set to `configDir`
 * (undefined = the default account: the variable is removed).
 */
export function relaunchCommand(kind: ShellKind, configDir: string | undefined, sessionId: string): string {
  if (!isSessionId(sessionId)) throw new Error('invalid session id');
  const run = `claude --resume ${sessionId}`;
  switch (kind) {
    case 'posix':
      return configDir ? `CLAUDE_CONFIG_DIR=${posixQuote(configDir)} ${run}` : `env -u CLAUDE_CONFIG_DIR ${run}`;
    case 'fish':
      return configDir ? `env CLAUDE_CONFIG_DIR=${fishQuote(configDir)} ${run}` : `env -u CLAUDE_CONFIG_DIR ${run}`;
    case 'pwsh':
      return configDir
        ? `$env:CLAUDE_CONFIG_DIR=${pwshQuote(configDir)}; ${run}`
        : `Remove-Item Env:CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue; ${run}`;
    case 'cmd':
      return configDir ? `set "CLAUDE_CONFIG_DIR=${configDir}" && ${run}` : `set "CLAUDE_CONFIG_DIR=" && ${run}`;
  }
}

/** The pid and its parents, nearest first. */
export function ancestors(table: { pid: number; ppid: number }[], pid: number): number[] {
  const parent = new Map(table.map((p) => [p.pid, p.ppid]));
  const out: number[] = [];
  const seen = new Set<number>();
  for (let cur: number | undefined = pid; cur && !seen.has(cur); cur = parent.get(cur)) {
    seen.add(cur);
    out.push(cur);
  }
  return out;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface TerminalLike {
  sendText(text: string, addNewLine?: boolean): void;
}

export type RestartOutcome = 'restarted' | 'gone' | 'cancelled' | 'timeout';

export interface RestartOptions {
  terminal: TerminalLike;
  pid: number;
  sessionId: string;
  kind: ShellKind;
  /** undefined = default account. */
  configDir: string | undefined;
  /** Folders where Claude Code writes `sessions/<pid>.json`. */
  configDirs: () => string[];
  cancelled: () => boolean;
  log?: (line: string) => void;
  idleTimeoutMs?: number;
  /** Injectable for tests. */
  alive?: (pid: number) => boolean;
  kill?: (pid: number) => void;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Waits until the chat is idle (twice in a row), exits it, then relaunches it on the new account.
 * Only acts when the process is still the one that asked for the switch.
 */
export async function restartSession(o: RestartOptions): Promise<RestartOutcome> {
  const sleep = o.sleep ?? defaultSleep;
  const alive = o.alive ?? isAlive;
  const kill =
    o.kill ??
    ((pid: number) => {
      try {
        process.kill(pid);
      } catch {
        /* already gone */
      }
    });
  const started = Date.now();
  let quiet = 0;
  while (quiet < 2) {
    if (o.cancelled()) return 'cancelled';
    if (!alive(o.pid)) return 'gone';
    if (Date.now() - started > (o.idleTimeoutMs ?? 30 * 60_000)) return 'timeout';
    quiet = sessionStatus(o.pid, o.configDirs()) === 'idle' ? quiet + 1 : 0;
    await sleep(quiet ? 1000 : 2000);
  }
  if (o.cancelled()) return 'cancelled';

  o.log?.(`[cli] exiting claude ${o.pid} to resume ${o.sessionId}`);
  o.terminal.sendText('/exit', true);
  for (let i = 0; i < 20 && alive(o.pid); i++) await sleep(500);
  if (alive(o.pid)) {
    o.log?.(`[cli] claude ${o.pid} did not exit, terminating it`);
    kill(o.pid);
    for (let i = 0; i < 10 && alive(o.pid); i++) await sleep(500);
  }
  await sleep(300); // let the shell draw its prompt before typing
  o.terminal.sendText(relaunchCommand(o.kind, o.configDir, o.sessionId), true);
  return 'restarted';
}
