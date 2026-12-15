import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function canonicalApprovalPath(path: string): string {
  // New output paths still resolve through their nearest existing ancestor.
  let current = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync(current), ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // A dangling symlink must never be treated as a new ordinary file.
      try {
        lstatSync(current);
        throw Error('Unresolved existing path');
      } catch (lookup) {
        if ((lookup as NodeJS.ErrnoException).code !== 'ENOENT') throw lookup;
      }
    }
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
// The Pi extension is loaded in a separate process. Embed these same patterns
// there so its short path cannot drift from the central approval policy.
export const protectedApprovalPatterns = [
  /(?:^|[/\\])(?:\.git|\.pi|\.tab-ai|\.cursor|\.vscode|\.idea|\.opencode|\.trae|\.antigravity|AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.gitmodules|\.gitattributes|\.gitlab-ci\.yml|Dockerfile|Makefile|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|pytest\.ini|conftest\.py|setup\.(?:py|cfg)|requirements[^/]*\.txt|uv\.lock|Cargo\.(?:toml|lock)|build\.rs|\.ssh|\.aws|\.kube|\.gnupg|\.codex|\.claude|\.agents|\.npmrc|\.netrc|\.env(?:\.[^/\\]+)?|credentials?(?:\.[^/\\]+)?|secrets?(?:\.[^/\\]+)?|keychains?|\.github)(?:[/\\]|$)/i,
  /(?:^|[/\\])(?:id_(?:rsa|ed25519|ecdsa)|auth\.json|[^/\\]+\.(?:pem|key|p12|pfx|keystore))$/i,
  /(?:^|[/\\])(?:\.bashrc|\.bash_profile|\.profile|\.zshrc|\.zshenv|\.gitconfig|\.envrc|\.docker|\.config|\.yarnrc(?:\.yml)?|\.pypirc|\.mcp\.json|mcp\.json|authorized_keys|id_dsa)(?:[/\\]|$)/i,
  /(?:^|[/\\])(?:\.git-credentials|\.npm|\.direnv|\.husky|\.circleci|\.buildkite|\.devcontainer|\.ssh2|\.azure|\.terraform|\.vault|\.authinfo|\.local\/share\/keyrings|Jenkinsfile|\.pre-commit-config\.yaml|\.gitlab|\.npmignore|\.yarn|\.pnpmfile\.cjs|\.zprofile|\.bash_login|\.bash_logout|\.zlogin|\.zlogout|\.zsh_history|\.bash_history)(?:[/\\]|$)/i,
  /(?:^|[/\\])(?:\.env[-_][^/\\]*|(?:[^/\\]*[-_.])?(?:tokens?|passwords?|secrets?|credentials?|private[-_]?key|api[-_]?key)(?:[-_.][^/\\]*)?|[^/\\]*\.(?:jks|kdbx|tfstate|ppk))$/i,
] as const;
export function protectedApprovalPath(path: string): boolean {
  return protectedApprovalPatterns.some((pattern) => pattern.test(path));
}
