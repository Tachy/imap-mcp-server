/**
 * Fork-only extensions (Tachy/imap-mcp-server). Kept in their own directory with a single
 * hook in `src/tools/index.ts`, so upstream (nikolausm/imap-mcp-server) merges stay trivial.
 * Each extension is opt-in via environment variables; without them the server behaves
 * exactly like upstream.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ImapService } from '../services/imap-service.js';
import type { AccountManager } from '../services/account-manager.js';
import { registerFilerExtension } from './filer/index.js';

/** Register extension tools and return the (possibly wrapped) IMAP service for all other tools. */
export function registerExtensions(
  server: McpServer,
  imapService: ImapService,
  accountManager: AccountManager,
): ImapService {
  return registerFilerExtension(server, imapService, accountManager);
}
