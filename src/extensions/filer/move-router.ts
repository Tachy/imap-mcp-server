import type { ImapService } from '../../services/imap-service.js';
import type { AccountManager } from '../../services/account-manager.js';
import { FilerClient, FilerError, type FilerResult } from './client.js';

/**
 * Decides who performs a move: this server (IMAP directly) or the Autofiler.
 *
 * Rule: a move whose source **or** destination is a folder the Autofiler watches
 * is done by the Autofiler, with the same effect as moving the mail by hand there
 * (learn the sender → folder rule and pull in the sender's other mail; moving
 * back to INBOX unlearns). The Autofiler knows the move is its own and does not
 * learn from it a second time. Everything else goes straight to IMAP.
 */

export type MoveRoute =
  | { kind: 'direct' }
  | { kind: 'filer'; account: string }
  | { kind: 'refuse'; reason: string };

/** Folders that look like Autofiler folders when the Autofiler cannot be asked. */
function looksLikeInboxSubfolder(name: string): boolean {
  return /^inbox[./]/i.test(name);
}

export async function routeMove(
  client: FilerClient,
  accountManager: AccountManager,
  accountId: string,
  folder: string,
  targetFolder: string,
): Promise<MoveRoute> {
  const email = accountManager.getAccount(accountId)?.user;
  if (!email) return { kind: 'direct' };

  let account: string | null;
  let managed: Set<string>;
  let inbox: string;
  try {
    account = await client.accountFor(email);
    if (!account) return { kind: 'direct' };
    const f = await client.folders(account);
    managed = new Set(f.folders.map(x => x.id));
    inbox = f.inbox;
  } catch (err) {
    // Autofiler down: we cannot tell which folders it owns. Refuse only what could be
    // one of them (INBOX subfolders); a direct move there would teach it a wrong rule.
    if (looksLikeInboxSubfolder(folder) || looksLikeInboxSubfolder(targetFolder)) {
      return { kind: 'refuse', reason: err instanceof Error ? err.message : String(err) };
    }
    return { kind: 'direct' };
  }

  const srcManaged = managed.has(folder);
  const dstManaged = managed.has(targetFolder);
  if (!srcManaged && !dstManaged) return { kind: 'direct' };
  if (!srcManaged && folder.toUpperCase() !== inbox.toUpperCase()) {
    return {
      kind: 'refuse',
      reason:
        `The Autofiler only files mail from INBOX or its own folders. Move the message from "${folder}" ` +
        'to INBOX first; if its sender has a rule the Autofiler files it automatically, otherwise ' +
        `move it from INBOX to "${targetFolder}" (or use imap_filer_file_email).`,
    };
  }
  return { kind: 'filer', account };
}

/** Short human-readable summary of a preview, for error messages. */
export function describePreview(res: FilerResult): string {
  const rules = (res.rules as Array<Record<string, unknown>> | undefined) ?? (res.rule ? [res.rule as Record<string, unknown>] : []);
  const parts = rules.map(r => {
    const extra: string[] = [];
    if (r.from_inbox) extra.push(`${r.from_inbox} from INBOX`);
    if (r.from_old_folder) extra.push(`${r.from_old_folder} from "${r.old_folder}"`);
    return `${r.sender} → "${r.rule_after}"${extra.length ? ` (also moves ${extra.join(', ')})` : ''}`;
  });
  return `would move ${res.would_move} message(s) in total: ${parts.join('; ')}`;
}

/**
 * Wrap `ImapService` so `moveEmail` goes through {@link routeMove}. All other
 * methods are forwarded unchanged. The tool layer (`imap_move_email`, move log,
 * move policy) stays exactly as upstream.
 */
export function routeMovesThroughFiler(
  imapService: ImapService,
  accountManager: AccountManager,
  client: FilerClient,
): ImapService {
  const moveEmail = async (
    accountId: string,
    folderName: string,
    uids: number | number[],
    targetFolder: string,
    options?: { createDestinationIfMissing?: boolean },
  ) => {
    const route = await routeMove(client, accountManager, accountId, folderName, targetFolder);
    if (route.kind === 'direct') {
      return imapService.moveEmail(accountId, folderName, uids, targetFolder, options);
    }
    if (route.kind === 'refuse') {
      throw new Error(route.reason);
    }

    const list = Array.isArray(uids) ? uids : [uids];
    let res: FilerResult;
    try {
      res = await client.move(route.account, { folder: folderName, uids: list, dest: targetFolder, learn: true, confirm: false });
    } catch (err) {
      if (err instanceof FilerError) throw new Error(err.message + (Object.keys(err.details).length ? ` ${JSON.stringify(err.details)}` : ''));
      throw err;
    }
    if (res.status === 'preview') {
      throw new Error(
        `Not moved: filing this into an Autofiler folder teaches it the rule and ${describePreview(res)}. ` +
        'To do that, call imap_filer_file_email with the same arguments and confirm: true ' +
        '(or learn: false to move only these messages without a rule).',
      );
    }
    const moved = Number(res.moved ?? list.length);
    const requested = Number(res.requested ?? list.length);
    if (res.status !== 'dry_run' && moved < requested) {
      throw new Error(`The Autofiler moved only ${moved} of ${requested} message(s); retry for the rest.`);
    }
    if (!Array.isArray(uids)) {
      return { path: folderName, destination: targetFolder };
    }
    return {
      path: folderName,
      destination: targetFolder,
      results: list.map(uid => ({ uid, destination: targetFolder })),
    };
  };

  return new Proxy(imapService, {
    get(target, prop, receiver) {
      if (prop === 'moveEmail') return moveEmail;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
