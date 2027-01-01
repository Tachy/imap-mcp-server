import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash, randomBytes } from 'crypto';
import { existsSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { z } from 'zod';
import { emailTools } from '../src/tools/email-tools.js';

const MAX = 5 * 1024 * 1024;

let handler: Function;
let inputSchema: any;

const mockServer = {
  registerTool: vi.fn((name: string, config: any, h: Function) => {
    if (name === 'imap_download_attachment') {
      handler = h;
      inputSchema = config.inputSchema;
    }
  }),
};
const mockImapService = { getAttachmentContent: vi.fn() };
const mockAccountManager = { resolveAccountId: (id: string) => id };

describe('imap_download_attachment returnContent', () => {
  // Created only by a write, so its absence proves that nothing was saved.
  const downloadRoot = join(tmpdir(), `imap-return-content-${process.pid}`);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('IMAP_DOWNLOAD_DIR', downloadRoot);
    emailTools(mockServer as any, mockImapService as any, mockAccountManager as any, {} as any);
  });

  afterEach(() => {
    rmSync(downloadRoot, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Parse through the published schema so its defaults are covered too.
  const call = (content: Buffer, contentType: string, filename: string, args: object = {}) => {
    mockImapService.getAttachmentContent.mockResolvedValueOnce({ content, contentType, filename });
    return handler(z.object(inputSchema).parse({ accountId: 'acc1', uid: 1, filename, ...args }));
  };

  it.each([
    ['application/pdf', 'rechnung.pdf'],
    ['image/png', 'scan.png'],
    ['application/octet-stream', 'daten.bin'],
  ])('returns the exact bytes, size and sha256 and saves nothing (%s)', async (type, name) => {
    const original = randomBytes(70_001);
    const logs = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));

    const result = await call(original, type, name, { returnContent: true, savePath: 'x/y.bin' });

    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0].text);
    expect(Buffer.from(parsed.contentBase64, 'base64').equals(original)).toBe(true);
    expect(parsed).toMatchObject({
      saved: false,
      filename: name,
      contentType: type,
      size: original.length,
      sha256: createHash('sha256').update(original).digest('hex'),
    });
    expect(parsed.path).toBeUndefined();
    expect(existsSync(downloadRoot)).toBe(false);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it('accepts exactly 5 MB', async () => {
    const result = await call(Buffer.alloc(MAX, 7), 'application/pdf', 'max.pdf', { returnContent: true });
    expect(JSON.parse(result.content[0].text).size).toBe(MAX);
  });

  it('rejects more than 5 MB with a clear error and saves nothing', async () => {
    await expect(call(Buffer.alloc(MAX + 1), 'application/pdf', 'big.pdf', { returnContent: true }))
      .rejects.toThrow(`Attachment is ${MAX + 1} bytes; returnContent allows at most ${MAX}`);
    expect(existsSync(downloadRoot)).toBe(false);
  });

  it('still saves the file by default', async () => {
    const result = await call(Buffer.from('abc'), 'application/octet-stream', 'daten.bin');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.saved).toBe(true);
    expect(parsed.contentBase64).toBeUndefined();
    expect(existsSync(parsed.path)).toBe(true);
  });
});
