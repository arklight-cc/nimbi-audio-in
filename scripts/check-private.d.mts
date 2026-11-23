export interface Leak {
  file: string;
  /** 1-based line in the new file, or 0 for a file-level problem. */
  line: number;
  kind: string;
}
export function envValues(text: string): string[];
export function privateWords(text: string): { words: string[]; envFiles: string[] };
export function containsWord(text: string, word: string): boolean;
export function findLeaks(diff: string, files: string[], secrets: string[], words: string[]): Leak[];
