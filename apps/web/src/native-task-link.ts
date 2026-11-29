export function nativeTaskLink(workspaceId: string, taskId: string, scheme = 'klaxon-dev') {
  return scheme + '://task/' + encodeURIComponent(workspaceId) + '/' + encodeURIComponent(taskId);
}

export function parseNativeTaskLink(link: string, scheme = 'klaxon-dev') {
  const prefix = scheme + '://task/';
  if (!link.startsWith(prefix) || link.length > 2400) return;
  const segments = link.slice(prefix.length).split('/');
  if (segments.length !== 2) return;
  try {
    const [workspaceId, taskId] = segments.map(decodeURIComponent);
    // eslint-disable-next-line no-control-regex -- Match backend public ID validation.
    if ([workspaceId, taskId].some(id => !id || id.length > 128 || /[\s\x00-\x1f\x7f]/u.test(id))) return;
    if (nativeTaskLink(workspaceId, taskId, scheme) === link) return { workspaceId, taskId };
  } catch {
    // Malformed URI encoding.
  }
}
