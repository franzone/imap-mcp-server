import { mkdir, realpath } from 'fs/promises';
import path from 'path';

// Opt-in filesystem confinement for tools that take a caller-chosen local path
// (attachment `path` on send/draft/reply, `savePath` on download). The caller
// is an LLM that also reads untrusted mail, so without this a prompt injection
// can attach any file the server's user can read (e.g. ~/.imap-mcp/.key) or
// write an attachment anywhere (e.g. a LaunchAgent). Unset = upstream behavior.
export const ATTACHMENT_DIR_ENV = 'IMAP_ATTACHMENT_DIR';

export function attachmentDirFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[ATTACHMENT_DIR_ENV]?.trim();
  return value ? path.resolve(value) : undefined;
}

export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Resolve symlinks in every existing ancestor so a link inside the root cannot
// point outside it. The non-existent tail (a file about to be written) is
// appended lexically after path.resolve has already collapsed any "..".
async function realpathAllowMissing(target: string): Promise<string> {
  let existing = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(await realpath(existing), ...tail);
    } catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(existing);
      if (parent === existing) throw err;
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

async function realRoot(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  return realpath(root);
}

// Returns the real path of `target` if it lies inside one of `roots`, else
// throws. Roots are created if missing so a fresh install works.
export async function confinePath(target: string, roots: string[], what: string): Promise<string> {
  const resolved = await realpathAllowMissing(target);
  const realRoots = await Promise.all(roots.map(realRoot));
  if (realRoots.some(root => isWithin(resolved, root))) return resolved;
  throw new Error(
    `${what} must be inside ${realRoots.join(' or ')} (${ATTACHMENT_DIR_ENV} restricts local file access). Got: ${target}`
  );
}
