// Shared by the project view and agent API. Read old schedules in place until an explicit edit.
export type TaskTimeline = { start?: string; end?: string; milestone: boolean; dependsOn: string[] };

export const isTimelineTag = (name: string) => /^(?:milestone$|(?:start|end):\s*\d{4}-\d{2}-\d{2}$|end:\s*due$|depends-on:\s*\S)/i.test(name.trim());
export const isPlanningTag = (name: string) => isTimelineTag(name) || /^workstream:/i.test(name.trim());

export function readTimeline(task: { publicId: string; tags?: string[]; timeline?: TaskTimeline }) {
  if (task.timeline) return { ...task.timeline, ambiguous: false, multipleStarts: false, multipleEnds: false };
  const tags = task.tags?.filter(isTimelineTag) ?? [];
  const values = (prefix: string) => tags.filter(tag => tag.toLowerCase().startsWith(prefix))
    .map(tag => tag.slice(prefix.length).trim()).filter(Boolean);
  const starts = values("start:");
  const ends = values("end:");
  const end = ends.length === 1 ? ends[0] : undefined;
  return {
    start: starts.length === 1 ? starts[0] : undefined,
    end: end?.toLowerCase() === "due" ? "due" : end,
    milestone: tags.some(tag => tag.toLowerCase() === "milestone"),
    dependsOn: [...new Set(values("depends-on:").filter(id => id !== task.publicId))],
    ambiguous: starts.length > 1 || ends.length > 1, multipleStarts: starts.length > 1, multipleEnds: ends.length > 1,
  };
}

export function schedule({ start, end, milestone, dependsOn }: TaskTimeline): TaskTimeline | undefined {
  if (start === undefined && end === undefined && !milestone && !dependsOn.length) return;
  return { ...(start !== undefined && { start }), ...(end !== undefined && { end }), milestone, dependsOn };
}
