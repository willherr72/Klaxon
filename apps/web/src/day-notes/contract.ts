import type { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';

export type DayNoteProps = {
  client: ConvexClient;
  workspaceId: string;
  localDate: string;
  connectionCount?: number;
  disabled: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onUnauthenticated: () => void;
  onWorkspaceUnavailable?: () => void;
};

type Scope = { workspaceId: string; localDate: string };
export type Note = { publicId: string; localDate: string; revision: number; body: string };
export type Save = Scope & { operationId: string; expectedRevision: number; body: string };
type Receipt = { targetPublicId: string; revision: number; workspacePublicId: string; activityEventId: string };
export const getNote = makeFunctionReference<'query', Scope, { note: Note | null }>('dayNotes:get');
export const saveNote = makeFunctionReference<'mutation', Save, Receipt>('dayNotes:save');
