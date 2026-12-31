import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ImapService } from '../../services/imap-service.js';
import type { AccountManager } from '../../services/account-manager.js';
import { FilerClient, filerConfigFromEnv } from './client.js';
import { routeMovesThroughFiler } from './move-router.js';
import { filerTools } from './tools.js';

/**
 * Autofiler extension (fork-only). Enabled by `IMAP_MCP_FILER_URL` + `IMAP_MCP_FILER_TOKEN`.
 *
 * - registers the `filer_*` tools (subject to `IMAP_MCP_ENABLED_TOOLS` like every tool)
 * - returns an `ImapService` whose `moveEmail` hands moves into/out of Autofiler folders to the Autofiler
 *
 * Without the variables it returns the service unchanged and registers nothing.
 */
export function registerFilerExtension(
  server: McpServer,
  imapService: ImapService,
  accountManager: AccountManager,
  env: NodeJS.ProcessEnv = process.env,
): ImapService {
  const cfg = filerConfigFromEnv(env);
  if (!cfg) return imapService;
  const client = new FilerClient(cfg);
  filerTools(server, accountManager, client);
  // stderr only — stdout is the JSON-RPC channel. Never log the token.
  console.error(`[imap-mcp] Autofiler extension enabled (${cfg.url}${cfg.client ? `, client ${cfg.client}` : ''}).`);
  return routeMovesThroughFiler(imapService, accountManager, client);
}
