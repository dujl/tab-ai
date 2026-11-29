import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function canonicalApprovalPath(path: string): string {
  // New output paths still resolve through their nearest existing ancestor.
  let current = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync(current), ...suffix);
    } catch {}
    const parent = resolve(current, '..');
    if (parent === current) throw Error('Unresolved path');
    suffix.unshift(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    current = parent;
  }
}
export function insideApprovalRoot(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
export function protectedApprovalPath(path: string): boolean {
  return (
    /(?:^|[/\\])(?:\.git|\.ssh|\.aws|\.kube|\.gnupg|\.codex|\.claude|\.agents|\.npmrc|\.netrc|\.env(?:\.[^/\\]+)?|credentials?(?:\.[^/\\]+)?|secrets?(?:\.[^/\\]+)?|keychains?|\.github)(?:[/\\]|$)/i.test(
      path,
    ) ||
    /(?:^|[/\\])(?:id_(?:rsa|ed25519|ecdsa)|auth\.json|[^/\\]+\.(?:pem|key|p12|pfx|keystore))$/i.test(
      path,
    )
  );
}
