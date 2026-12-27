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
// Pi embeds the read patterns in its separate extension process.
export const sensitiveSecretPatterns = [
  /(?:^|[/\\])\.env(?!\.(?:example|sample|template|dist)(?:[/\\]|$))(?:[._-][^/\\]*)?(?:[/\\]|$)/i,
  /(?:^|[/\\])(?:id_(?:rsa|ed25519|ecdsa|dsa)[^/\\]*|authorized_keys|auth\.json|[^/\\]*\.(?:pem|key|p8|p12|pfx|keystore|jks|kdbx|tfstate|ppk|kubeconfig))$/i,
  /(?:^|[/\\])(?:\.ssh2?|\.aws|\.azure|\.kube|\.gnupg|\.vault|\.terraform|\.npm|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.git-credentials|\.authinfo|\.local[/\\]share[/\\]keyrings|keychains?)(?:[/\\]|$)/i,
  /(?:^|[/\\])(?:\.bashrc|\.bash_profile|\.profile|\.zshrc|\.zshenv|\.zprofile|\.bash_login|\.bash_logout|\.zlogin|\.zlogout|\.zsh_history|\.bash_history|\.gitconfig|\.envrc|\.direnv|\.docker|\.config|\.yarnrc(?:\.yml)?|\.?mcp\.json)(?:[/\\]|$)/i,
  /(?:^|[/\\])(?:\.git|\.pi|\.tab-ai|\.cursor|\.vscode|\.idea|\.opencode|\.trae|\.antigravity|\.codex|\.claude|\.agents)(?:[/\\]|$)/i,
  /(?:^|[/\\])service-account[^/\\]*\.json$/i,
  // Credential names describe ordinary source files too. Apply this exception
  // only to the basename heuristic, never to explicit keys or secret directories.
  /(?:^|[/\\])(?![^/\\]*\.(?:tsx?|mts|cts|jsx?|mjs|cjs|pyi?|go|rs|java|kt|scala|rb|php|c|cc|cpp|h|hpp|cs|swift|css|scss|less|html|vue|svelte|mdx?|sql|graphql|proto)$)[^/\\]*(?:token|password|secret|credential|private[-_]?key|api[-_]?key)[^/\\]*$/i,
] as const;
export const protectedConfigPatterns = [
  /(?:^|[/\\])(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|\.gitmodules|\.gitattributes|\.gitlab-ci\.yml|\.gitlab|\.github|\.husky|\.circleci|\.buildkite|\.devcontainer|\.pre-commit-config\.yaml|\.npmignore|\.yarn|\.pnpmfile\.cjs)(?:[/\\]|$)/i,
  /(?:^|[/\\])(?:Jenkinsfile|Dockerfile|(?:docker-)?compose[^/\\]*\.ya?ml|Makefile|package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|\.?pytest\.ini|conftest\.py|setup\.(?:py|cfg)|requirements[^/\\]*\.txt|uv\.lock|Cargo\.(?:toml|lock)|build\.rs|go\.(?:mod|sum))$/i,
  /(?:^|[/\\])(?:(?:vite|vitest|jest|eslint|webpack|rollup|babel)\.config\.[^/\\]+|\.eslintrc[^/\\]*|tsconfig[^/\\]*\.json)$/i,
] as const;
export const protectedApprovalPatterns = [
  ...sensitiveSecretPatterns,
  ...protectedConfigPatterns,
] as const;

export function sensitiveSecretPath(path: string): boolean {
  return sensitiveSecretPatterns.some((pattern) => pattern.test(path));
}
export function protectedConfigPath(path: string): boolean {
  return protectedConfigPatterns.some((pattern) => pattern.test(path));
}
export function protectedApprovalPath(path: string, mode: 'read' | 'write' = 'write'): boolean {
  return sensitiveSecretPath(path) || (mode === 'write' && protectedConfigPath(path));
}
