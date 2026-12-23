import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';

// DOWNLOAD_DIR is a module-level const in email-tools, so set it before import.
const TMP = path.join(os.tmpdir(), `imap-attach-dir-${process.pid}`);
const DOWNLOAD_DIR = path.join(TMP, 'downloads');
const ATTACH_DIR = path.join(TMP, 'outbox');
const OUTSIDE_DIR = path.join(TMP, 'secrets');
process.env.IMAP_DOWNLOAD_DIR = DOWNLOAD_DIR;

const { emailTools } = await import('../src/tools/email-tools.js');
const { isWithin } = await import('../src/utils/path-confinement.js');

const handlers: Record<string, Function> = {};
const mockServer = {
  registerTool: vi.fn((name: string, _schema: any, handler: Function) => {
    handlers[name] = handler;
  }),
};
const account: any = { id: 'acc1', name: 'Test', email: 'user@example.com', user: 'user@example.com' };
const mockImapService = { appendToSentFolder: vi.fn(), getAttachmentContent: vi.fn() };
const mockAccountManager = { resolveAccountId: (id: string) => id ?? 'acc1', getAccount: vi.fn(async () => account) };
const mockSmtpService = {
  composeRaw: vi.fn(async () => Buffer.from('RAW')),
  sendEmail: vi.fn(async () => ({ messageId: '<m@example.com>', rawMessage: 'RAW' })),
};

const send = (attPath: string) =>
  handlers.imap_send_email({
    accountId: 'acc1',
    to: 'rcpt@example.com',
    subject: 'Hi',
    text: 'Hello',
    dryRun: true,
    attachments: [{ filename: 'f.txt', path: attPath }],
  });

const download = (savePath?: string) =>
  handlers.imap_download_attachment({ accountId: 'acc1', folder: 'INBOX', uid: 1, filename: 'a.txt', savePath, extractText: false });

describe('IMAP_ATTACHMENT_DIR confinement', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await fsp.mkdir(ATTACH_DIR, { recursive: true });
    await fsp.mkdir(OUTSIDE_DIR, { recursive: true });
    await fsp.writeFile(path.join(ATTACH_DIR, 'ok.txt'), 'ok');
    await fsp.writeFile(path.join(OUTSIDE_DIR, 'key'), 'secret');
    mockImapService.getAttachmentContent.mockResolvedValue({
      content: Buffer.from('data'),
      contentType: 'application/octet-stream',
      filename: 'a.txt',
    });
    emailTools(mockServer as any, mockImapService as any, mockAccountManager as any, mockSmtpService as any);
  });

  afterEach(() => {
    delete process.env.IMAP_ATTACHMENT_DIR;
  });

  afterAll(async () => {
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it('isWithin handles siblings that share a prefix', () => {
    expect(isWithin('/a/b/c', '/a/b')).toBe(true);
    expect(isWithin('/a/b', '/a/b')).toBe(true);
    expect(isWithin('/a/bc', '/a/b')).toBe(false);
    expect(isWithin('/a', '/a/b')).toBe(false);
  });

  it('leaves path attachments unrestricted when unset (upstream behavior)', async () => {
    const result = await send(path.join(OUTSIDE_DIR, 'key'));
    expect(JSON.parse(result.content[0].text).success).toBe(true);
  });

  it('allows a file inside the attachment directory', async () => {
    process.env.IMAP_ATTACHMENT_DIR = ATTACH_DIR;
    const result = await send(path.join(ATTACH_DIR, 'ok.txt'));
    expect(JSON.parse(result.content[0].text).success).toBe(true);
  });

  it('allows a file returned by imap_upload_file', async () => {
    process.env.IMAP_ATTACHMENT_DIR = ATTACH_DIR;
    const up = await handlers.imap_upload_file({ filename: 'u.txt', content: Buffer.from('u').toString('base64') });
    const result = await send(JSON.parse(up.content[0].text).path);
    expect(JSON.parse(result.content[0].text).success).toBe(true);
  });

  it.each([
    ['an absolute path outside', () => path.join(OUTSIDE_DIR, 'key')],
    ['a ../ traversal', () => path.join(ATTACH_DIR, '..', 'secrets', 'key')],
    ['a sibling dir sharing the prefix', () => `${ATTACH_DIR}-evil/key`],
  ])('rejects %s', async (_label, target) => {
    process.env.IMAP_ATTACHMENT_DIR = ATTACH_DIR;
    await fsp.mkdir(`${ATTACH_DIR}-evil`, { recursive: true });
    await fsp.writeFile(`${ATTACH_DIR}-evil/key`, 'secret');
    await expect(send(target())).rejects.toThrow(/must be inside/);
    expect(mockSmtpService.composeRaw).not.toHaveBeenCalled();
  });

  it('rejects a symlink inside the directory that points outside', async () => {
    process.env.IMAP_ATTACHMENT_DIR = ATTACH_DIR;
    const link = path.join(ATTACH_DIR, 'link.txt');
    await fsp.rm(link, { force: true });
    await fsp.symlink(path.join(OUTSIDE_DIR, 'key'), link);
    await expect(send(link)).rejects.toThrow(/must be inside/);
  });

  it('leaves download savePath unrestricted when unset', async () => {
    const target = path.join(OUTSIDE_DIR, 'saved.txt');
    const result = await download(target);
    expect(JSON.parse(result.content[0].text).path).toBe(target);
  });

  it('rejects a download savePath outside the download directory', async () => {
    process.env.IMAP_ATTACHMENT_DIR = ATTACH_DIR;
    await expect(download(path.join(OUTSIDE_DIR, 'evil.plist'))).rejects.toThrow(/savePath must be inside/);
    await expect(fsp.access(path.join(OUTSIDE_DIR, 'evil.plist'))).rejects.toThrow();
    expect(mockImapService.getAttachmentContent).not.toHaveBeenCalled();
  });

  it('allows a download savePath inside the download directory, including new subfolders', async () => {
    process.env.IMAP_ATTACHMENT_DIR = ATTACH_DIR;
    const result = await download(path.join(DOWNLOAD_DIR, 'sub', 'a.txt'));
    const saved = JSON.parse(result.content[0].text).path;
    expect(isWithin(saved, await fsp.realpath(DOWNLOAD_DIR))).toBe(true);
    expect(await fsp.readFile(saved, 'utf8')).toBe('data');
  });

  it('still saves to the download directory when no savePath is given', async () => {
    process.env.IMAP_ATTACHMENT_DIR = ATTACH_DIR;
    const result = await download();
    expect(JSON.parse(result.content[0].text).path).toBe(path.join(DOWNLOAD_DIR, 'a.txt'));
  });
});
