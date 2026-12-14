import { isPlanningTag } from '../../../backend/convex/model/taskTimeline';
export { isPlanningTag };
import type { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { watchQuery } from '../watch-query';

/** The colors a tag can show in; tags.css draws each in light and dark. */
export const tagColors = ['slate', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'] as const;
export type TagColor = typeof tagColors[number];
export const tagColorNames: Record<TagColor, string> = {
  slate: 'Gray', red: 'Red', orange: 'Orange', amber: 'Yellow', green: 'Green', teal: 'Teal', blue: 'Blue', violet: 'Purple', pink: 'Pink',
};
export type Tag = { publicId: string; name: string; color: TagColor; rank: number; revision: number };
export type TagCommand =
  | { kind: 'create'; name: string; color?: TagColor }
  | { kind: 'update'; publicId: string; expectedRevision: number; name?: string; color?: TagColor }
  | { kind: 'delete'; publicId: string; expectedRevision: number };

export const tagsApi = {
  list: makeFunctionReference<'query', { workspaceId: string }, Tag[]>('tags:list'),
  apply: makeFunctionReference<'mutation', { workspaceId: string; command: TagCommand }, Tag | null>('tags:apply'),
  tagged: makeFunctionReference<'query', { workspaceId: string; tag: string }, { inbox: TaggedTask[]; waiting: TaggedTask[]; partial: boolean }>('tags:tagged'),
};
/** A Backlog task as the tagged read returns it. */
export type TaggedTask = {
  publicId: string; title: string; status: 'inbox' | 'waiting'; revision: number; priority?: 'none' | 'low' | 'normal' | 'high' | 'urgent';
  estimateMinutes?: number; waitingPerson?: string; followUpDate?: string; plannedDate?: string; tags?: string[];
};

/** The same limits the server keeps. */
export const tagNameLimit = 128;
export const tagListLimit = 100;
/** Most tags are one short word; the field stays short so chips stay readable. */
export const tagInputLimit = 32;

export const tagKey = (name: string) => name.toLocaleLowerCase('en-US');
export const cleanTagName = (name: string) => name.replace(/\s+/g, ' ').trim();

/**
 * The workspace's tag list, read once however many views show tags. Views call `watchTags` while they are shown;
 * the list stays watched while any of them is.
 */
export const tagState = $state<{ workspaceId?: string; tags: Tag[] | undefined }>({ tags: undefined });

let watching: { client: ConvexClient; workspaceId: string; stop: () => void; users: number } | undefined;

export function watchTags(client: ConvexClient, workspaceId: string) {
  if (watching && (watching.client !== client || watching.workspaceId !== workspaceId)) {
    watching.stop();
    watching = undefined;
  }
  if (!watching) {
    tagState.workspaceId = workspaceId;
    tagState.tags = undefined;
    const stop = watchQuery(client, tagsApi.list, { workspaceId }, tags => {
      if (tagState.workspaceId === workspaceId) tagState.tags = tags.filter(tag => !isPlanningTag(tag.name));
    }, () => {
      // Tags only color and sort; without the list, tags still show by name.
    }, { showCached: true });
    watching = { client, workspaceId, stop, users: 0 };
  }
  const current = watching;
  current.users += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    current.users -= 1;
    if (current.users === 0 && watching === current) {
      current.stop();
      watching = undefined;
    }
  };
}

/** The listed tag a task's tag names, matched without regard to case. */
export function listedTag(name: string, tags = tagState.tags) {
  const key = tagKey(name);
  return tags?.find(tag => tagKey(tag.name) === key);
}

/** Whether a task carries the tag named `key`. */
export function hasTag(task: { tags?: string[] }, key: string) {
  return Boolean(task.tags?.some(tag => tagKey(tag) === key));
}

export const hasVisibleTags = (tags?: string[]) => tags?.some(tag => !isPlanningTag(tag));

/** A task's tags in list order, unknown ones last, so chips line up the same way on every card. */
export function orderedTags(names: string[] | undefined, tags = tagState.tags) {
  if (!names?.length) return [];
  const rank = (name: string) => {
    const index = tags?.findIndex(tag => tagKey(tag.name) === tagKey(name)) ?? -1;
    return index < 0 ? Infinity : index;
  };
  return names.filter(name => !isPlanningTag(name)).map(name => ({ name, color: listedTag(name, tags)?.color })).sort((a, b) => rank(a.name) - rank(b.name));
}
