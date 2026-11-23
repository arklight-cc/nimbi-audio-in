// Blocks a commit that would publish secrets or the owner's private words.
// Runs as the pre-commit hook (.githooks/pre-commit). It never prints the matched value.
//
// Sources (all gitignored, never committed):
//   .env             every value of KEY=VALUE (6 characters or longer)
//   .private-words   one word per line (case-insensitive). "#" starts a comment.
//                    "env:<path>" adds the values of another env file.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Paths that must never be committed, whatever they contain. */
const FORBIDDEN_PATHS = [/^\.env(\..*)?$/, /(^|\/)\.env$/, /^config\/local\.toml$/, /^data\//, /^\.private-words$/];
const ALLOWED_ENV_FILES = [/^\.env\.example$/];

/** Values of an env file (KEY=VALUE lines). Short values are skipped to avoid noise. */
export function envValues(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (value.length >= 6) out.push(value);
  }
  return out;
}

/** Words and extra env file paths from a .private-words file. */
export function privateWords(text) {
  const words = [];
  const envFiles = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('env:')) envFiles.push(line.slice(4).trim());
    else words.push(line);
  }
  return { words, envFiles };
}

const isLatinWord = (w) => /^[A-Za-z0-9._-]+$/.test(w);

/**
 * Whether text contains the private word. Latin words count only when they stand on their own:
 * not right after a letter, and not followed by a lowercase letter (so "token" does not match "ken",
 * but "kenName" and "ken_x" do). Other scripts (Japanese, ...) match anywhere.
 */
export function containsWord(text, word) {
  const lower = text.toLowerCase();
  const w = word.toLowerCase();
  if (!isLatinWord(word)) return lower.includes(w);
  for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + 1)) {
    const before = text[at - 1] ?? '';
    const after = text[at + w.length] ?? '';
    if (!/[A-Za-z]/.test(before) && !/[a-z]/.test(after)) return true;
  }
  return false;
}

/**
 * Finds leaks in a unified diff (only added lines are checked) and in file names.
 * Returns where each leak is and what kind it is, never the value itself.
 */
export function findLeaks(diff, files, secrets, words) {
  const leaks = [];
  for (const f of files) {
    if (FORBIDDEN_PATHS.some((p) => p.test(f)) && !ALLOWED_ENV_FILES.some((p) => p.test(f))) leaks.push({ file: f, line: 0, kind: 'forbidden file' });
    words.forEach((w, i) => {
      if (containsWord(f, w)) leaks.push({ file: f, line: 0, kind: `private word #${i + 1} in the file name` });
    });
  }
  let file = '';
  let lineNo = 0;
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith('+++ ')) {
      file = raw.replace(/^\+\+\+ (b\/)?/, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith('+')) {
      const text = raw.slice(1);
      if (secrets.some((s) => text.includes(s))) leaks.push({ file, line: lineNo, kind: 'a value from an env file' });
      words.forEach((w, i) => {
        if (containsWord(text, w)) leaks.push({ file, line: lineNo, kind: `private word #${i + 1}` });
      });
      lineNo++;
    } else if (!raw.startsWith('-')) {
      lineNo++;
    }
  }
  return leaks;
}

function main() {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
  const { words, envFiles } = privateWords(read(resolve(root, '.private-words')));
  const secrets = [resolve(root, '.env'), ...envFiles.map((p) => resolve(root, p))].flatMap((p) => envValues(read(p)));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const files = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR']).split(/\r?\n/).filter(Boolean);
  const diff = git(['diff', '--cached', '-U0', '--no-color', '--diff-filter=ACMR']);
  const leaks = findLeaks(diff, files, secrets, words);
  if (!existsSync(resolve(root, '.private-words'))) console.warn('check-private: no .private-words file, only secrets and forbidden files are checked');
  if (leaks.length === 0) return;
  console.error('check-private: commit blocked. Remove these before committing:');
  for (const l of leaks) console.error(`  ${l.file}${l.line ? `:${l.line}` : ''}  (${l.kind})`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
