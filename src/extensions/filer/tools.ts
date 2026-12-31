import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AccountManager } from '../../services/account-manager.js';
import { parseSerializedArray } from '../../utils/array-input.js';
import { checkMoveTarget } from '../../utils/move-policy.js';
import { FilerClient, FilerError } from './client.js';

const accountSelector = {
  accountId: z.string().optional().describe('Account ID (from imap_list_accounts). Optional if accountName is given or only one account is configured.'),
  accountName: z.string().optional().describe('Account name instead of accountId. Optional if accountId is given or only one account is configured.'),
};

const uidList = (description: string) =>
  z.preprocess(
    value => parseSerializedArray(value, 'uid'),
    z.union([z.coerce.number(), z.array(z.coerce.number())])
  ).describe(description);

const ABOUT =
  'The Autofiler is a service on the mail server that learns "sender → folder" rules: when a message is moved ' +
  'into one of the INBOX subfolders it watches, all mail from that sender goes there from then on (including the ' +
  'sender\'s other messages still in INBOX). Moving a message back to INBOX unlearns the rule.';

function json(payload: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
}

function failure(err: unknown) {
  if (err instanceof FilerError) {
    return json({ success: false, error: err.code, message: err.message, ...err.details });
  }
  return json({ success: false, message: err instanceof Error ? err.message : String(err) });
}

export function filerTools(server: McpServer, accountManager: AccountManager, client: FilerClient): void {
  /** Autofiler account for the selected MCP account, or an error if it does not manage that mailbox. */
  const filerAccount = async (accountId?: string, accountName?: string): Promise<string> => {
    const id = accountManager.resolveAccountId(accountId, accountName);
    const email = accountManager.getAccount(id)?.user;
    const account = email ? await client.accountFor(email) : null;
    if (!account) {
      throw new Error(`The Autofiler does not manage the mailbox of this account (${email ?? id}). Use the imap_* tools.`);
    }
    return account;
  };

  server.registerTool('imap_filer_status', {
    description: `${ABOUT} Shows whether the Autofiler is running for this mailbox (last poll, number of rules, pending catch-up moves) and which folders it watches (IMAP names, e.g. "INBOX/Orders"). Call this first to learn which folders are Autofiler folders.`,
    inputSchema: { ...accountSelector },
  }, async ({ accountId, accountName }) => {
    try {
      const account = await filerAccount(accountId, accountName);
      const [status, folders] = await Promise.all([client.status(account), client.folders(account, true)]);
      return json({ success: true, ...status, inbox: folders.inbox, folders: folders.folders });
    } catch (err) {
      return failure(err);
    }
  });

  server.registerTool('imap_filer_list_rules', {
    description: `${ABOUT} Lists the current rules (sender → folder, with creation time). Filter by part of a sender address and/or by folder (IMAP name or display path).`,
    inputSchema: {
      ...accountSelector,
      sender: z.string().optional().describe('Only rules whose sender address contains this text (case-insensitive), e.g. "amazon" or "@dhl.de".'),
      folder: z.string().optional().describe('Only rules for this folder, as IMAP name ("INBOX/Orders") or display path ("Orders").'),
    },
  }, async ({ accountId, accountName, sender, folder }) => {
    try {
      return json({ success: true, ...(await client.rules(await filerAccount(accountId, accountName), { sender, folder })) });
    } catch (err) {
      return failure(err);
    }
  });

  server.registerTool('imap_filer_explain', {
    description: `${ABOUT} Explains where mail from one sender ends up and why: the rule (if any) and since when, whether the sender is excluded, and how many of its messages are in INBOX and each watched folder. Use it before changing a rule or when the user asks "why did this land in X?".`,
    inputSchema: {
      ...accountSelector,
      sender: z.string().describe('Exact sender address (the visible From address), e.g. "shop@example.com".'),
    },
  }, async ({ accountId, accountName, sender }) => {
    try {
      return json({ success: true, ...(await client.explain(await filerAccount(accountId, accountName), sender)) });
    } catch (err) {
      return failure(err);
    }
  });

  server.registerTool('imap_filer_set_rule', {
    description: `${ABOUT} Sets or changes the rule for a sender without moving a specific message first. The Autofiler then moves ALL of that sender's messages from INBOX (and, when changing a rule, from the old rule folder) into the new folder — completely, never partially. If that moves any messages, the first call only returns a preview (status "preview" with counts); call again with confirm: true to execute.`,
    inputSchema: {
      ...accountSelector,
      sender: z.string().describe('Exact sender address (visible From address).'),
      folder: z.string().describe('Target folder: an Autofiler folder, IMAP name as listed by imap_filer_status (e.g. "INBOX/Orders").'),
      confirm: z.boolean().optional().describe('Execute after you have seen the preview and the user agrees with the number of messages that will move (default: false = preview only when messages would move).'),
    },
  }, async ({ accountId, accountName, sender, folder, confirm }) => {
    try {
      const res = await client.setRule(await filerAccount(accountId, accountName), sender, folder, confirm ?? false);
      return json({ success: res.status !== 'incomplete', ...res });
    } catch (err) {
      return failure(err);
    }
  });

  server.registerTool('imap_filer_delete_rule', {
    description: `${ABOUT} Deletes the rule for a sender. Nothing is moved: the sender's messages stay where they are, and new mail from that sender stays in INBOX.`,
    inputSchema: {
      ...accountSelector,
      sender: z.string().describe('Exact sender address whose rule should be removed.'),
    },
  }, async ({ accountId, accountName, sender }) => {
    try {
      return json({ success: true, ...(await client.deleteRule(await filerAccount(accountId, accountName), sender)) });
    } catch (err) {
      return failure(err);
    }
  });

  server.registerTool('imap_filer_file_email', {
    description: `${ABOUT} Files messages into an Autofiler folder (or moves them out of one) the way a person would by hand, but performed by the Autofiler itself. imap_move_email does the same automatically for Autofiler folders; use this tool when you need confirm or learn. With learn (default true) the sender's rule is learned and the sender's other INBOX messages are moved along; if that moves more than the given messages, the first call returns a preview and you repeat it with confirm: true. learn: false moves only the given messages without creating a rule. Moving from an Autofiler folder back to INBOX unlearns the rule (learn: false is refused there, because the rule would refile the message at once). Moving from an Autofiler folder to e.g. Trash keeps the rule. The source must be INBOX or an Autofiler folder.`,
    inputSchema: {
      ...accountSelector,
      folder: z.string().default('INBOX').describe('Source folder: INBOX or an Autofiler folder (IMAP name).'),
      uid: uidList('Single email UID or array of UIDs in the source folder.').nonoptional(),
      targetFolder: z.string().describe('Destination folder (IMAP name). An Autofiler folder, INBOX, or another folder such as Trash when moving out of an Autofiler folder.'),
      learn: z.boolean().optional().describe('Learn/unlearn the sender rule like a manual move (default: true).'),
      confirm: z.boolean().optional().describe('Execute even though more messages than the given ones will move (only after seeing the preview; default: false).'),
    },
  }, async ({ accountId, accountName, folder, uid, targetFolder, learn, confirm }) => {
    const policyError = checkMoveTarget(targetFolder);
    if (policyError) {
      return json({ success: false, message: `Not moved to ${targetFolder}`, error: policyError, movedCount: 0 });
    }
    try {
      const account = await filerAccount(accountId, accountName);
      const uids = Array.isArray(uid) ? uid : [uid];
      const res = await client.move(account, { folder, uids, dest: targetFolder, learn: learn ?? true, confirm: confirm ?? false });
      return json({ success: res.status === 'done' || res.status === 'dry_run' || res.status === 'preview', ...res });
    } catch (err) {
      return failure(err);
    }
  });
}
