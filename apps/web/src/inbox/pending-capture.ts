export type CaptureScope = { userId: string; workspaceId: string; workspacePublicId: string };
export type PendingCapture = { operationId: string; publicId: string; body: string };

export function captureCreate(entry: PendingCapture) {
  return { kind: 'capture.create' as const, publicId: entry.publicId, body: entry.body };
}

export function confirmsCapture(receipt: unknown, scope: CaptureScope, entry: PendingCapture) {
  if (!receipt || typeof receipt !== 'object') return false;
  const result = receipt as Record<string, unknown>;
  return result.workspacePublicId === scope.workspacePublicId && result.targetPublicId === entry.publicId
    && result.revision === 1 && typeof result.activityEventId === 'string' && Boolean(result.activityEventId.trim());
}
