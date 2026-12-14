// Git helpers on a throwaway repository. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as g from '../scripts/lib/git.mjs';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();

test('abortCherryPick discards a half-done resolution with unstaged edits on top of staged ones', () => {
  Object.assign(process.env, env);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bpt-git-'));
  sh(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'f'), 'a\n'); sh(dir, 'add', 'f'); sh(dir, 'commit', '-qm', 'base');
  sh(dir, 'checkout', '-qb', 'other');
  fs.writeFileSync(path.join(dir, 'f'), 'b\n'); fs.writeFileSync(path.join(dir, 'new'), 'n\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'other');
  sh(dir, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'f'), 'c\n'); sh(dir, 'commit', '-qam', 'main');
  const head = sh(dir, 'rev-parse', 'HEAD');
  assert.equal(g.cherryPick(dir, 'other').ok, false);
  // A resolver staged a resolution, then kept editing: `cherry-pick --abort` alone refuses ("not uptodate").
  fs.writeFileSync(path.join(dir, 'f'), 'resolved\n'); sh(dir, 'add', 'f');
  fs.writeFileSync(path.join(dir, 'f'), 'resolved, then edited\n');
  fs.writeFileSync(path.join(dir, 'new'), 'edited\n');
  assert.match(sh(dir, 'status', '--porcelain'), /^MM f$/m);
  g.abortCherryPick(dir);
  const st = g.state(dir);
  assert.deepEqual([st.cherryPicking, st.dirty, st.head], [false, false, head]);
  assert.equal(fs.existsSync(path.join(dir, 'new')), false, 'the file the pick added goes with it');
  g.abortCherryPick(dir); // nothing in progress: a no-op
});
