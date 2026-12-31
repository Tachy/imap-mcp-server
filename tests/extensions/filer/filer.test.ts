import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FilerClient, filerConfigFromEnv, type FilerConfig } from '../../../src/extensions/filer/client.js';
import { routeMove, routeMovesThroughFiler } from '../../../src/extensions/filer/move-router.js';
import { filerTools } from '../../../src/extensions/filer/tools.js';
import { registerFilerExtension } from '../../../src/extensions/filer/index.js';
import { emailTools } from '../../../src/tools/email-tools.js';

const CFG: FilerConfig = { url: 'http://127.0.0.1:8766/v1', token: 't', client: 'mcp-test', timeoutMs: 1000, folderCacheMs: 60_000 };

type Call = { method: string; path: string; body?: any };

/** Minimal in-memory stand-in for the Autofiler API. `reply` decides the answer to POST /move etc. */
function fakeFiler(reply: (call: Call) => { status?: number; body: any } | undefined = () => undefined) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string, init: any) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname.replace(/^\/v1/, '') + u.search, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    expect(init.headers.Authorization).toBe('Bearer t');
    const custom = reply(call);
    let out: { status?: number; body: any };
    if (custom) out = custom;
    else if (call.path === '/accounts') out = { body: { accounts: [{ name: 'gutshof', email: 'me@x.de' }] } };
    else if (call.path.endsWith('/folders')) out = { body: { inbox: 'INBOX', folders: [{ id: 'INBOX/Shops', path: 'Shops' }] } };
    else out = { body: { status: 'done', moved: 1, requested: 1 } };
    return new Response(JSON.stringify(out.body), { status: out.status ?? 200 });
  });
  return { client: new FilerClient(CFG, impl as any), calls, impl };
}

const accountManager = {
  resolveAccountId: (id?: string) => id ?? 'acc1',
  getAccount: (id: string) => (id === 'acc1' ? { id, name: 'johannes', user: 'Me@x.de' } : { id, name: 'edda', user: 'edda@x.de' }),
};

describe('filerConfigFromEnv', () => {
  it('is disabled without URL and requires a token and a loopback host', () => {
    expect(filerConfigFromEnv({})).toBeNull();
    expect(() => filerConfigFromEnv({ IMAP_MCP_FILER_URL: 'http://127.0.0.1:1' })).toThrow(/TOKEN/);
    expect(() => filerConfigFromEnv({ IMAP_MCP_FILER_URL: 'http://example.com', IMAP_MCP_FILER_TOKEN: 'x' })).toThrow(/this machine/);
    expect(filerConfigFromEnv({ IMAP_MCP_FILER_URL: 'http://localhost:8766/', IMAP_MCP_FILER_TOKEN: 'x' })!.url)
      .toBe('http://localhost:8766/v1');
  });

  it('registers nothing and keeps the service when not configured', () => {
    const server = { registerTool: vi.fn() };
    const svc = {} as any;
    expect(registerFilerExtension(server as any, svc, accountManager as any, {})).toBe(svc);
    expect(server.registerTool).not.toHaveBeenCalled();
  });
});

describe('routeMove', () => {
  it('routes by folder ownership', async () => {
    const { client } = fakeFiler();
    const r = (from: string, to: string, acc = 'acc1') => routeMove(client, accountManager as any, acc, from, to);
    expect(await r('INBOX', 'INBOX/Shops')).toEqual({ kind: 'filer', account: 'gutshof' });
    expect(await r('INBOX/Shops', 'INBOX')).toEqual({ kind: 'filer', account: 'gutshof' });
    expect(await r('INBOX/Shops', 'Papierkorb')).toEqual({ kind: 'filer', account: 'gutshof' });
    expect(await r('INBOX', 'Papierkorb')).toEqual({ kind: 'direct' });
    expect((await r('Papierkorb', 'INBOX/Shops')).kind).toBe('refuse');
    expect(await r('INBOX', 'INBOX/Shops', 'acc2')).toEqual({ kind: 'direct' }); // mailbox not managed
  });

  it('refuses only possible Autofiler folders when the Autofiler is down', async () => {
    const client = new FilerClient(CFG, (async () => { throw new Error('ECONNREFUSED'); }) as any);
    const r = (from: string, to: string) => routeMove(client, accountManager as any, 'acc1', from, to);
    expect((await r('INBOX', 'INBOX/Shops')).kind).toBe('refuse');
    expect((await r('INBOX/Whatever', 'Papierkorb')).kind).toBe('refuse');
    expect(await r('INBOX', 'Papierkorb')).toEqual({ kind: 'direct' });
    expect(await r('Ablage/X', 'Archiv')).toEqual({ kind: 'direct' });
  });
});

describe('imap_move_email through the router', () => {
  let handler: Function;
  const imap = { moveEmail: vi.fn(async () => ({ path: 'INBOX', destination: 'Papierkorb', uidMap: new Map([[5, 9]]) })) };
  const server = { registerTool: vi.fn((name: string, _s: any, h: Function) => { if (name === 'imap_move_email') handler = h; }) };

  const setup = (reply?: Parameters<typeof fakeFiler>[0]) => {
    const f = fakeFiler(reply);
    emailTools(server as any, routeMovesThroughFiler(imap as any, accountManager as any, f.client), accountManager as any, {} as any);
    return f;
  };
  const run = async (args: any) => JSON.parse((await handler({ accountId: 'acc1', ...args })).content[0].text);

  beforeEach(() => { vi.clearAllMocks(); });

  it('moves directly when no Autofiler folder is involved', async () => {
    setup();
    const res = await run({ folder: 'INBOX', uid: 5, targetFolder: 'Papierkorb' });
    expect(res.success).toBe(true);
    expect(imap.moveEmail).toHaveBeenCalledOnce();
  });

  it('hands moves into Autofiler folders to the Autofiler (learn, no confirm)', async () => {
    const f = setup();
    const res = await run({ folder: 'INBOX', uid: [5, 6], targetFolder: 'INBOX/Shops' });
    expect(res.success).toBe(true);
    expect(res.movedCount).toBe(2);
    expect(imap.moveEmail).not.toHaveBeenCalled();
    const move = f.calls.find(c => c.path.endsWith('/move'))!;
    expect(move.body).toEqual({ folder: 'INBOX', uids: [5, 6], dest: 'INBOX/Shops', learn: true, confirm: false, client: 'mcp-test' });
  });

  it('turns a bulk preview into an error that points to imap_filer_file_email', async () => {
    setup(c => c.path.endsWith('/move') ? { body: {
      status: 'preview', would_move: 40, requested: 1,
      rules: [{ sender: 'shop@x.de', rule_after: 'Shops', from_inbox: 39, from_old_folder: 0 }],
    } } : undefined);
    const res = await run({ folder: 'INBOX', uid: 5, targetFolder: 'INBOX/Shops' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/would move 40.*39 from INBOX.*imap_filer_file_email.*confirm: true/s);
    expect(imap.moveEmail).not.toHaveBeenCalled();
  });

  it('passes Autofiler errors through and never falls back to a direct move', async () => {
    setup(c => c.path.endsWith('/move') ? { status: 409, body: { error: 'rule_would_refile', message: 'Regel holt sie zurück', senders: ['a@x.de'] } } : undefined);
    const res = await run({ folder: 'INBOX/Shops', uid: 5, targetFolder: 'INBOX' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Regel holt sie zurück.*a@x\.de/);
    expect(imap.moveEmail).not.toHaveBeenCalled();
  });
});

describe('imap_filer_* tools', () => {
  const handlers: Record<string, Function> = {};
  const server = { registerTool: vi.fn((name: string, _s: any, h: Function) => { handlers[name] = h; }) };
  const run = async (name: string, args: any) => JSON.parse((await handlers[name]({ accountId: 'acc1', ...args })).content[0].text);

  it('registers the six tools', () => {
    filerTools(server as any, accountManager as any, fakeFiler().client);
    expect(Object.keys(handlers).sort()).toEqual([
      'imap_filer_delete_rule', 'imap_filer_explain', 'imap_filer_file_email', 'imap_filer_list_rules', 'imap_filer_set_rule', 'imap_filer_status',
    ]);
  });

  it('file_email forwards learn/confirm and reports previews as success', async () => {
    const f = fakeFiler(c => c.path.endsWith('/move') ? { body: { status: 'preview', would_move: 3 } } : undefined);
    filerTools(server as any, accountManager as any, f.client);
    const res = await run('imap_filer_file_email', { folder: 'INBOX', uid: [1, 2], targetFolder: 'INBOX/Shops', confirm: true, learn: false });
    expect(res).toMatchObject({ success: true, status: 'preview' });
    expect(f.calls.at(-1)!.body).toMatchObject({ uids: [1, 2], learn: false, confirm: true });
  });

  it('set_rule, delete_rule, explain, list and status hit the right endpoints', async () => {
    const f = fakeFiler(c => {
      if (c.path.includes('/status')) return { body: { rules: 3 } };
      if (c.path.includes('/rules') && c.method === 'GET') return { body: { count: 1, rules: [] } };
      if (c.path.includes('/explain')) return { body: { sender: 'a@x.de', rule: null } };
      return undefined;
    });
    filerTools(server as any, accountManager as any, f.client);
    expect((await run('imap_filer_status', {})).folders[0].id).toBe('INBOX/Shops');
    expect((await run('imap_filer_list_rules', { sender: 'a@' })).count).toBe(1);
    expect((await run('imap_filer_explain', { sender: 'a@x.de' })).sender).toBe('a@x.de');
    await run('imap_filer_set_rule', { sender: 'a@x.de', folder: 'INBOX/Shops' });
    await run('imap_filer_delete_rule', { sender: 'a@x.de' });
    const paths = f.calls.map(c => `${c.method} ${c.path}`);
    expect(paths).toContain('PUT /accounts/gutshof/rules');
    expect(paths).toContain('DELETE /accounts/gutshof/rules?sender=a%40x.de&client=mcp-test');
    expect(paths).toContain('GET /accounts/gutshof/rules?sender=a%40');
  });

  it('refuses mailboxes the Autofiler does not manage', async () => {
    filerTools(server as any, accountManager as any, fakeFiler().client);
    const res = await run('imap_filer_list_rules', { accountId: 'acc2' });
    expect(res.success).toBe(false);
    expect(res.message).toMatch(/does not manage/);
  });
});

describe('tool allowlist', () => {
  it('imap_filer_* tools pass IMAP_MCP_ENABLED_TOOLS (which adds the imap_ prefix)', async () => {
    const { resolveEnabledTools } = await import('../../../src/tools/index.js');
    const allowed = resolveEnabledTools({ IMAP_MCP_ENABLED_TOOLS: 'imap_filer_status,filer_explain' })!;
    expect(allowed.has('imap_filer_status')).toBe(true);
    expect(allowed.has('imap_filer_explain')).toBe(true);
  });
});
