// Repositories on the desk: added by slug (with the clone that holds the worktrees) or from the clone you are in.
import * as db from './db.mjs';
import * as git from './git.mjs';
import { login } from './github.mjs';

/** Add (or update) a repository. The checkout's remotes say which one is upstream and which one is my fork. */
export async function addRepo(slug, { checkout = null } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug || '')) throw new Error(`"${slug}" is not owner/name`);
  checkout = git.expand(checkout);
  if (checkout && !git.isGit(checkout)) throw new Error(`${checkout} is not a git checkout`);
  if (checkout) checkout = git.mainCheckout(checkout) || checkout;
  const prev = db.get('SELECT * FROM repos WHERE slug = ?', slug);
  let upstream = prev?.upstream_remote || null; let push = prev?.push_remote || null;
  if (checkout) {
    const rs = git.remotes(checkout);
    upstream = rs.find((r) => r.slug?.toLowerCase() === slug.toLowerCase())?.name || upstream;
    const me = (await login().catch(() => db.meta('login')) || '').toLowerCase();
    const name = slug.split('/')[1].toLowerCase();
    push = rs.find((r) => r.slug?.toLowerCase() === `${me}/${name}`)?.name || push || upstream;
    if (!upstream) throw new Error(`no remote in ${checkout} points at ${slug}`);
  }
  if (prev) db.run('UPDATE repos SET checkout = COALESCE(?, checkout), upstream_remote = ?, push_remote = ?, enabled = 1 WHERE slug = ?', checkout, upstream, push, slug);
  else db.run('INSERT INTO repos (slug, checkout, upstream_remote, push_remote, created_at) VALUES (?,?,?,?,?)', slug, checkout, upstream, push, db.now());
  return db.repo(slug);
}

/** The repository of a clone: its remote that points at a non-fork (origin first), or the one named. */
export function slugOfClone(dir) {
  const main = git.mainCheckout(dir);
  if (!main) throw new Error(`${dir} is not a git checkout`);
  const rs = git.remotes(main).filter((r) => r.slug);
  const known = db.repos().find((r) => rs.some((x) => x.slug.toLowerCase() === r.slug.toLowerCase()));
  if (known) return known.slug;
  return (rs.find((r) => r.name === 'upstream') || rs.find((r) => r.name === 'origin') || rs[0])?.slug || null;
}
