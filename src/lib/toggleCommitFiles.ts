export function toggleCommitFiles(included: ReadonlySet<string>, paths: readonly string[]) {
  const remove = paths.every(path => included.has(path));
  const next = new Set(included);
  for (const path of paths) {
    if (remove) next.delete(path);
    else next.add(path);
  }
  return next;
}
