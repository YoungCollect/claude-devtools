export interface ClientProfile {
  label: 'Claude Code' | 'Codex CLI';
  binary: 'claude' | 'codex';
}

export const CLAUDE_CODE = {
  label: 'Claude Code',
  binary: 'claude',
  pointAt: (proxyUrl: string) => ({ env: { ANTHROPIC_BASE_URL: proxyUrl }, args: [] }),
} as const;

export const CODEX_CLI = { label: 'Codex CLI', binary: 'codex' } as const satisfies ClientProfile;

export function runCommand(uiPort = 4142, client: ClientProfile = CLAUDE_CODE): string {
  const command = client.binary === 'codex' ? 'claude-devtools run codex' : 'claude-devtools run';
  return uiPort === 4142 ? command : command + ' --ui-port ' + uiPort;
}

export function manualRunCommand(proxyUrl: string): string {
  return 'ANTHROPIC_BASE_URL=' + proxyUrl + ' claude';
}
