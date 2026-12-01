import type { IconName } from './icons';

export type TaskOrigin = { kind: 'manual' | 'capture' | 'integration' | 'agent' } | { kind: 'legacy'; label?: string };

const providers: Record<string, { label: string; icon: IconName }> = {
  linear: { label: 'Linear', icon: 'layers' },
  outlook: { label: 'Outlook', icon: 'calendar' },
  github: { label: 'GitHub', icon: 'github' },
  obsidian: { label: 'Obsidian', icon: 'file' },
};

/** A short, accessible label and icon for where a task came from. Imports stay distinguishable from manual capture. */
export function taskOrigin(origin: TaskOrigin | undefined, provider?: string): { label: string; icon: IconName } | undefined {
  switch (origin?.kind) {
    case 'integration': return provider && providers[provider] ? providers[provider] : { label: 'Integration', icon: 'link' };
    case 'agent': return { label: 'Dot', icon: 'spark' };
    case 'capture': return { label: 'Capture', icon: 'capture' };
    case 'legacy': return { label: origin.label || 'Klaxon v1', icon: 'bell' };
    case 'manual': return { label: 'Klaxon', icon: 'bell' };
    default: return undefined;
  }
}
