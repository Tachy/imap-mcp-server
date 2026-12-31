/**
 * HTTP client for the local Autofiler API (Tachy/exchange-autofiler, `autofiler/api.py`).
 *
 * The Autofiler learns "sender → folder" rules from mail moved into the INBOX
 * subfolders it watches, and files new mail by those rules. To keep its rules
 * consistent, this server never moves mail into or out of those folders
 * itself: it asks the Autofiler to do it (see `move-router.ts`).
 */

export interface FilerConfig {
  /** Base URL incl. version, e.g. `http://127.0.0.1:8766/v1`. */
  url: string;
  token: string;
  /** Name sent as `client` so the Autofiler log shows who asked (e.g. `mcp-triage`). */
  client?: string;
  /** Request timeout in ms; must exceed the Autofiler's own `[api] timeout`. */
  timeoutMs: number;
  /** How long the list of watched folders is cached, in ms. */
  folderCacheMs: number;
}

/** Read the extension config from the environment. `null` = extension disabled. */
export function filerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FilerConfig | null {
  const url = env.IMAP_MCP_FILER_URL?.trim();
  if (!url) return null;
  const token = env.IMAP_MCP_FILER_TOKEN?.trim();
  if (!token) {
    throw new Error('IMAP_MCP_FILER_URL is set but IMAP_MCP_FILER_TOKEN is missing.');
  }
  // Loopback only: the Autofiler runs on this machine. Keeps the "no third-party network
  // calls" rule of AGENTS.md intact even if the variable is misconfigured.
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`IMAP_MCP_FILER_URL is not a valid URL: ${url}`);
  }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    throw new Error(`IMAP_MCP_FILER_URL must point to this machine (127.0.0.1/localhost/::1), got ${host}.`);
  }
  const base = url.replace(/\/+$/, '');
  return {
    url: base.endsWith('/v1') ? base : `${base}/v1`,
    token,
    client: env.IMAP_MCP_FILER_CLIENT?.trim() || undefined,
    timeoutMs: Number(env.IMAP_MCP_FILER_TIMEOUT_MS) || 40_000,
    folderCacheMs: Number(env.IMAP_MCP_FILER_FOLDER_CACHE_MS) || 60_000,
  };
}

/** Error returned by the Autofiler (HTTP status + its JSON body). */
export class FilerError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'FilerError';
  }
}

export interface FilerAccount { name: string; email: string }
export interface FilerFolders { inbox: string; folders: Array<{ id: string; path: string }> }

/** Result of a move or rule change. `status: "preview"` means nothing was done yet. */
export interface FilerResult {
  status: 'done' | 'incomplete' | 'preview' | 'unchanged' | 'dry_run';
  [key: string]: unknown;
}

export type Fetch = typeof fetch;

export class FilerClient {
  private accounts: Promise<FilerAccount[]> | null = null;
  private folderCache = new Map<string, { at: number; folders: FilerFolders }>();

  constructor(private readonly cfg: FilerConfig, private readonly fetchImpl: Fetch = fetch) {}

  get clientName(): string | undefined {
    return this.cfg.client;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.url}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.cfg.token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (err) {
      throw new FilerError(503, 'unreachable',
        `Autofiler not reachable (${err instanceof Error ? err.message : String(err)}). ` +
        'Moves into or out of its folders are refused until it is back, so it does not learn wrong rules.');
    }
    let data: any = null;
    try {
      data = await res.json();
    } catch {
      // fall through with data = null
    }
    if (!res.ok) {
      const { error, message, ...details } = data ?? {};
      throw new FilerError(res.status, error ?? 'http_error', `Autofiler: ${message ?? `HTTP ${res.status}`}`, details);
    }
    return data as T;
  }

  /** Autofiler account for an IMAP login (e-mail address), or `null` if it does not manage that mailbox. */
  async accountFor(email: string): Promise<string | null> {
    if (!this.accounts) {
      this.accounts = this.request<{ accounts: FilerAccount[] }>('GET', '/accounts')
        .then(r => r.accounts)
        .catch(err => { this.accounts = null; throw err; });
    }
    const wanted = email.trim().toLowerCase();
    const match = (await this.accounts).find(a => a.email.toLowerCase() === wanted);
    return match ? match.name : null;
  }

  async folders(account: string, fresh = false): Promise<FilerFolders> {
    const hit = this.folderCache.get(account);
    if (!fresh && hit && Date.now() - hit.at < this.cfg.folderCacheMs) return hit.folders;
    const folders = await this.request<FilerFolders>('GET', `/accounts/${encodeURIComponent(account)}/folders`);
    this.folderCache.set(account, { at: Date.now(), folders });
    return folders;
  }

  status(account: string) {
    return this.request<Record<string, unknown>>('GET', `/accounts/${encodeURIComponent(account)}/status`);
  }

  rules(account: string, filter: { sender?: string; folder?: string } = {}) {
    const q = new URLSearchParams();
    if (filter.sender) q.set('sender', filter.sender);
    if (filter.folder) q.set('folder', filter.folder);
    const qs = q.toString();
    return this.request<Record<string, unknown>>('GET', `/accounts/${encodeURIComponent(account)}/rules${qs ? `?${qs}` : ''}`);
  }

  explain(account: string, sender: string) {
    return this.request<Record<string, unknown>>(
      'GET', `/accounts/${encodeURIComponent(account)}/explain?sender=${encodeURIComponent(sender)}`);
  }

  setRule(account: string, sender: string, folder: string, confirm: boolean) {
    return this.request<FilerResult>('PUT', `/accounts/${encodeURIComponent(account)}/rules`,
      { sender, folder, confirm, client: this.cfg.client });
  }

  deleteRule(account: string, sender: string) {
    const q = new URLSearchParams({ sender });
    if (this.cfg.client) q.set('client', this.cfg.client);
    return this.request<FilerResult>('DELETE', `/accounts/${encodeURIComponent(account)}/rules?${q}`);
  }

  move(account: string, req: { folder: string; uids: number[]; dest: string; learn: boolean; confirm: boolean }) {
    return this.request<FilerResult>('POST', `/accounts/${encodeURIComponent(account)}/move`,
      { ...req, client: this.cfg.client });
  }
}
