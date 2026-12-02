import { CODEX_CLI, runCommand } from '../core/clients.js';
import type { ServerConfig } from './api.js';

export interface RunCommand {
  label: 'Claude Code' | 'Codex CLI';
  command: string;
}

export function runCommands(config: ServerConfig | undefined): RunCommand[] {
  if (!config) return [];
  const commands: RunCommand[] = [{ label: 'Claude Code', command: runCommand(config.uiPort) }];
  if (config.codex) commands.push({ label: CODEX_CLI.label, command: runCommand(config.uiPort, CODEX_CLI) });
  return commands;
}

export function primaryRunCommand(config: ServerConfig | undefined): string {
  return config ? runCommand(config.uiPort) : '';
}
