import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/** Choose the upstream using Codex's own login state, including keychain-backed logins. */
export async function codexLaunchArgs(proxyUrl: string, customGateway: boolean): Promise<string[]> {
  if (customGateway) {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error('Set OPENAI_API_KEY for --codex-upstream. A keyless local gateway can use a placeholder.');
    }
    return providerArgs(proxyUrl, 'custom', 'OPENAI_API_KEY');
  }

  // Some versions include part of a credential in the status text. Keep it
  // out of diagnostics, including subprocess errors containing stderr.
  const login = await new Promise<string>((resolve, reject) => {
    execFile('codex', ['login', 'status'], { timeout: 5000 }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') return reject(new Error('Install codex and make it available on PATH.'));
      resolve(error ? '' : stdout + stderr);
    });
  });
  if (/ChatGPT/i.test(login)) return providerArgs(proxyUrl, 'chatgpt');
  if (/API key/i.test(login)) return providerArgs(proxyUrl, 'api');
  if (process.env.OPENAI_API_KEY) return providerArgs(proxyUrl, 'api', 'OPENAI_API_KEY');
  throw new Error('Run codex login or set OPENAI_API_KEY for OpenAI capture, or use --codex-upstream with your Responses gateway.');
}

function providerArgs(proxyUrl: string, route: 'chatgpt' | 'api' | 'custom', envKey?: string): string[] {
  const provider = 'model_providers.claude_devtools.';
  const args = [
    '-c', 'model_provider="claude_devtools"',
    '-c', provider + 'name="Codex capture"',
    '-c', provider + 'wire_api="responses"',
    '-c', provider + 'base_url=' + JSON.stringify(proxyUrl + '/codex/' + route),
    '-c', provider + 'http_headers.x-claude-devtools-launch-id=' + JSON.stringify(randomUUID()),
    '-c', provider + 'supports_websockets=false',
    '-c', 'features.enable_request_compression=false',
  ];
  if (envKey) args.push('-c', provider + 'env_key=' + JSON.stringify(envKey));
  else if (route !== 'custom') args.push('-c', provider + 'requires_openai_auth=true');
  return args;
}
