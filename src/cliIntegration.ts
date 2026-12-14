/**
 * `/switch-account` inside the Claude Code CLI.
 *
 * A slash command (a markdown file in `<config>/commands`) runs a tiny shell shim. The shim only
 * writes a request file under `<root>/cli/requests` and prints the answer the extension writes
 * back; the extension validates the account, switches, and restarts the session. The shim never
 * touches profiles.json and nothing here reads or sends a token.
 *
 * No `vscode` import: everything here is plain Node so it can be unit tested.
 */
import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from './util';

export const INTEGRATION_VERSION = 1;
const MARK = 'managed by claude-account-switch';
export const COMMAND_NAME = 'switch-account';
/** A request nobody answered within this time is dropped. */
export const REQUEST_TTL_MS = 60_000;

export interface AccountRow {
  id: string;
  name: string;
  email?: string;
  active: boolean;
  loggedIn: boolean;
  quota?: string;
}

export type Resolved = { ok: true; id: string } | { ok: false; message: string };

/** By id, name or email (exact, case-insensitive), then by unique prefix of those. */
export function resolveAccount(query: string, rows: AccountRow[]): Resolved {
  const q = query.trim().toLowerCase();
  if (!q) return { ok: false, message: 'Say which account: /switch-account <name or email>.' };
  const keys = (r: AccountRow) => [r.id, r.name, r.email ?? ''].map((s) => s.toLowerCase()).filter(Boolean);
  const pick = (hits: AccountRow[]): Resolved | undefined => {
    if (hits.length === 1) return { ok: true, id: hits[0].id };
    if (hits.length > 1) {
      return { ok: false, message: `“${query.trim()}” matches several accounts: ${hits.map((h) => h.name).join(', ')}. Be more specific.` };
    }
    return undefined;
  };
  return (
    pick(rows.filter((r) => keys(r).some((k) => k === q))) ??
    pick(rows.filter((r) => keys(r).some((k) => k.startsWith(q)))) ?? {
      ok: false,
      message: `No account matches “${query.trim()}”. Run /switch-account with no argument to list them.`,
    }
  );
}

/** Text the shim prints when called without an argument. */
export function formatAccounts(rows: AccountRow[]): string {
  const width = Math.max(0, ...rows.map((r) => r.name.length));
  const lines = rows.map((r) => {
    const detail = [r.email ?? (r.loggedIn ? '' : 'not logged in'), r.quota ?? ''].filter(Boolean).join('  ');
    return `${r.active ? '*' : ' '} ${r.name.padEnd(width)}  ${detail}`.trimEnd();
  });
  return ['Claude accounts (* = active). Switch with /switch-account <name or email>:', ...lines, ''].join('\n');
}

// ───────────────────────── request protocol ─────────────────────────

export interface CliPaths {
  dir: string;
  requests: string;
  accounts: string;
  shim: string;
}

export function cliPaths(root: string): CliPaths {
  return {
    dir: path.join(root, 'cli'),
    requests: path.join(root, 'cli', 'requests'),
    accounts: path.join(root, 'cli', 'accounts.txt'),
    shim: path.join(root, 'bin', 'claude-switch'),
  };
}

export interface SwitchRequest {
  id: string;
  target: string;
  claudePid?: number;
  sessionId?: string;
}

const SESSION_ID = /^[0-9a-f][0-9a-f-]{6,62}$/i;
export const isSessionId = (s: string | undefined): s is string => !!s && SESSION_ID.test(s);

/** `key=value` lines, as written by the shim (no JSON tooling in sh). */
export function parseRequest(id: string, text: string): SwitchRequest {
  const kv = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const pid = Number(kv.get('claudePid'));
  const sid = kv.get('sessionId');
  return {
    id,
    target: kv.get('target') ?? '',
    claudePid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
    sessionId: isSessionId(sid) ? sid : undefined,
  };
}

export interface PendingRequest {
  id: string;
  file: string;
  mtimeMs: number;
}

export function listRequests(requestsDir: string): PendingRequest[] {
  let names: string[];
  try {
    names = fs.readdirSync(requestsDir);
  } catch {
    return [];
  }
  const out: PendingRequest[] = [];
  for (const n of names) {
    if (!n.endsWith('.req')) continue;
    const file = path.join(requestsDir, n);
    try {
      out.push({ id: n.slice(0, -4), file, mtimeMs: fs.statSync(file).mtimeMs });
    } catch {
      /* answered or removed meanwhile */
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs);
}

/** Atomic: `rename` succeeds for exactly one window. Returns the claimed file, or undefined if another window won. */
export function claimRequest(file: string, windowId: string | number): string | undefined {
  const claimed = `${file.slice(0, -4)}.claim-${windowId}`;
  try {
    fs.renameSync(file, claimed);
    return claimed;
  } catch {
    return undefined;
  }
}

export function writeResult(requestsDir: string, id: string, message: string): void {
  writeFileAtomic(path.join(requestsDir, `${id}.res`), message.trim() + '\n', 0o600);
}

/** Removes leftovers of requests older than the TTL (shim gone, window crashed…). */
export function sweepRequests(requestsDir: string, now = Date.now()): void {
  let names: string[];
  try {
    names = fs.readdirSync(requestsDir);
  } catch {
    return;
  }
  for (const n of names) {
    const file = path.join(requestsDir, n);
    try {
      if (now - fs.statSync(file).mtimeMs > REQUEST_TTL_MS) fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
}

// ───────────────────────── files installed ─────────────────────────

export function shimScript(): string {
  return `#!/bin/sh
# ${MARK} v${INTEGRATION_VERSION}
# Asks the Claude Account Switch VS Code extension to switch account, and prints its answer.
root=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd) || exit 1
dir="$root/cli"
if [ -z "$*" ]; then
  if [ -f "$dir/accounts.txt" ]; then cat "$dir/accounts.txt"; else echo "No account list yet: open VS Code with the Claude Account Switch extension."; fi
  exit 0
fi
target=$(printf '%s' "$*" | tr '\\r\\n' '  ')
mkdir -p "$dir/requests" || exit 1
req="$dir/requests/$(date +%s)-$$"
{
  printf 'target=%s\\n' "$target"
  printf 'claudePid=%s\\n' "$CLAUDE_PID"
  printf 'sessionId=%s\\n' "$CLAUDE_CODE_SESSION_ID"
} > "$req.tmp" && mv "$req.tmp" "$req.req" || exit 1
i=0
while [ "$i" -lt 25 ]; do
  if [ -f "$req.res" ]; then cat "$req.res"; rm -f "$req.res"; exit 0; fi
  sleep 0.2
  i=$((i + 1))
done
rm -f "$req.req"
echo "No answer from VS Code (is the Claude Account Switch extension running?). Nothing was changed."
exit 1
`;
}

/** Always forward slashes: the command runs in bash, also on Windows (Git Bash). */
const shimRef = (shim: string) => shim.replace(/\\/g, '/');

export function commandFile(shim: string): string {
  const s = shimRef(shim);
  return `---
description: Switch Claude account; this session restarts on it
argument-hint: [account name or email]
allowed-tools: Bash(${s}:*)
disable-model-invocation: true
---
<!-- ${MARK} v${INTEGRATION_VERSION} -->
Output of the account switch:

!\`"${s}" "$ARGUMENTS"\`

Repeat that output to the user in one short line. Do nothing else and call no tools.
`;
}

const versionOf = (text: string): number | undefined => {
  const m = new RegExp(`${MARK} v(\\d+)`).exec(text);
  return m ? Number(m[1]) : undefined;
};

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

export interface InstallResult {
  written: string[];
  /** Existing files we did not create: left alone. */
  skipped: string[];
}

function writeManaged(file: string, content: string, mode: number, res: InstallResult): void {
  const cur = readText(file);
  if (cur !== undefined) {
    if (versionOf(cur) === undefined) {
      res.skipped.push(file);
      return;
    }
    if (cur === content) return;
  }
  writeFileAtomic(file, content, mode);
  res.written.push(file);
}

/** `<dir>/commands` of each config folder, once per real location (shared folders are links to ~/.claude). */
function commandDirs(claudeDirs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of claudeDirs) {
    const cmd = path.join(d, 'commands');
    let real = cmd;
    try {
      real = fs.realpathSync(cmd);
    } catch {
      /* not created yet */
    }
    if (seen.has(real)) continue;
    seen.add(real);
    out.push(cmd);
  }
  return out;
}

export function installIntegration(root: string, claudeDirs: string[]): InstallResult {
  const p = cliPaths(root);
  const res: InstallResult = { written: [], skipped: [] };
  writeManaged(p.shim, shimScript(), 0o755, res);
  fs.mkdirSync(p.requests, { recursive: true, mode: 0o700 });
  const md = commandFile(p.shim);
  for (const dir of commandDirs(claudeDirs)) writeManaged(path.join(dir, `${COMMAND_NAME}.md`), md, 0o644, res);
  return res;
}

/** True when something we manage is missing or older than this extension's version. */
export function integrationOutdated(root: string, claudeDirs: string[]): boolean {
  const p = cliPaths(root);
  const files = [p.shim, ...commandDirs(claudeDirs).map((d) => path.join(d, `${COMMAND_NAME}.md`))];
  return files.some((f) => {
    const t = readText(f);
    return t === undefined || (versionOf(t) !== undefined && versionOf(t) !== INTEGRATION_VERSION);
  });
}

export function uninstallIntegration(root: string, claudeDirs: string[]): string[] {
  const p = cliPaths(root);
  const removed: string[] = [];
  const files = [p.shim, ...commandDirs(claudeDirs).map((d) => path.join(d, `${COMMAND_NAME}.md`))];
  for (const f of files) {
    const t = readText(f);
    if (t === undefined || versionOf(t) === undefined) continue; // not ours: keep
    fs.rmSync(f, { force: true });
    removed.push(f);
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
  return removed;
}
