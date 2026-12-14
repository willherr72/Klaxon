type Assignment = { workstream?: string; tags?: string[] };

const tagged = (tag: string) => tag.toLowerCase().startsWith('workstream:');

/** Timeline's original explicit tag remains readable until the owner replaces it. */
export function workstreamOf(task: Assignment, choices: string[] = []) {
  if (task.workstream) return task.workstream;
  const names = task.tags?.filter(tagged).map(tag => tag.slice('workstream:'.length).trim()).filter(Boolean);
  if (names?.length !== 1) return '';
  return choices.find(name => name.toLowerCase() === names[0].toLowerCase()) ?? names[0];
}

export function assignWorkstream(task: Assignment, name: string) {
  const tags = task.tags?.filter(tag => !tagged(tag));
  return {
    workstream: name || null,
    ...(tags && tags.length !== task.tags?.length ? { tags: tags.length ? tags : null } : {}),
  };
}
