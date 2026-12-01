// GitHub web-editor links for one file. The repo is account.yaml github.infra_repo.

// GitHub's own limit on a URL is about 8 KB; the encoded value has to leave room for the rest.
const MAX_VALUE = 7000;

const base = (repo: string) => `https://github.com/${repo}`;

/** prefilled=false when the escaped YAML is over 7000 chars: the link then opens an empty file to paste into. */
export function newFileUrl(repo: string, path: string, yaml: string): { url: string; prefilled: boolean } {
  const head = `${base(repo)}/new/main?filename=${encodeURIComponent(path)}`;
  const value = encodeURIComponent(yaml);
  return value.length > MAX_VALUE ? { url: head, prefilled: false } : { url: `${head}&value=${value}`, prefilled: true };
}

export const editFileUrl = (repo: string, path: string): string => `${base(repo)}/edit/main/${path}`;
export const deleteFileUrl = (repo: string, path: string): string => `${base(repo)}/delete/main/${path}`;
export const historyUrl = (repo: string, path: string): string => `${base(repo)}/commits/main/${path}`;
