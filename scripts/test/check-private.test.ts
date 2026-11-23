import { describe, expect, it } from 'vitest';
import { containsWord, envValues, findLeaks, privateWords } from '../check-private.mjs';

const diffOf = (file: string, lines: string[]) =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join('\n');

describe('check-private', () => {
  it('reads env values and skips short ones and comments', () => {
    expect(envValues('# c\nTOKEN="abc.def.ghi"\nSHORT=ab\nKEY=sk-test-123456\n')).toEqual(['abc.def.ghi', 'sk-test-123456']);
  });

  it('reads private words and extra env files', () => {
    expect(privateWords('taro  # owner\n\nenv:../old/.env\nHanako\n')).toEqual({ words: ['taro', 'Hanako'], envFiles: ['../old/.env'] });
  });

  it('finds a secret on the right line without exposing it', () => {
    const leaks = findLeaks(diffOf('src/a.ts', ['const a = 1;', 'const t = "sk-test-123456";']), ['src/a.ts'], ['sk-test-123456'], []);
    expect(leaks).toEqual([{ file: 'src/a.ts', line: 2, kind: 'a value from an env file' }]);
    expect(JSON.stringify(leaks)).not.toContain('sk-test-123456');
  });

  it('finds private words case-insensitively', () => {
    const leaks = findLeaks(diffOf('docs/x.md', ['Hello TARO']), ['docs/x.md'], [], ['taro']);
    expect(leaks).toEqual([{ file: 'docs/x.md', line: 1, kind: 'private word #1' }]);
  });

  it('matches Latin words only on their own, other scripts anywhere', () => {
    expect(containsWord('a token here', 'ken')).toBe(false); // inside a longer word
    expect(containsWord('Hi Ken!', 'ken')).toBe(true);
    expect(containsWord('kenName', 'ken')).toBe(true); // camelCase start
    expect(containsWord('user_ken_2', 'ken')).toBe(true);
    expect(containsWord('はなこさん', 'はなこ')).toBe(true);
  });

  it('blocks forbidden files but allows .env.example', () => {
    const files = ['.env', 'config/local.toml', 'data/memory.db', '.private-words', '.env.example', 'src/ok.ts'];
    expect(findLeaks('', files, [], []).map((l) => l.file)).toEqual(['.env', 'config/local.toml', 'data/memory.db', '.private-words']);
  });

  it('ignores removed lines', () => {
    const diff = ['--- a/a.ts', '+++ b/a.ts', '@@ -1,1 +1,1 @@', '-old taro', '+new'].join('\n');
    expect(findLeaks(diff, ['a.ts'], [], ['taro'])).toEqual([]);
  });
});
