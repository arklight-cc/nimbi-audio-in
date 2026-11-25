import type { ModuleCatalog } from '@arklight/nimbi-kernel';
import { HearingModule } from './module.ts';

export * from './segmenter.ts';
export * from './levels.ts';
export * from './module.ts';

/** The modules this package offers to `nimbi run` (the kernel's [kernel] packages). */
export const nimbiModules: ModuleCatalog = {
  'hearing': () => new HearingModule(),
};
