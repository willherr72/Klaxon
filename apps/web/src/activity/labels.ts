import type { IconName } from '../ui/icons';

/** Plain-language names for activity events. Unknown actions fall back to a readable form of the action key. */
const actionLabels: Record<string, string> = {
  'task.create': 'Task created',
  'task.update': 'Task updated',
  'task.reorder': 'Task order changed',
  'capture.create': 'Thought captured',
  'reminder.create': 'Reminder created',
  'planning.preview': 'Plan proposed',
  'planning.apply': 'Daily plan updated',
  'planning.approve': 'Plan approved',
  'planning.reject': 'Plan declined',
  'link.add': 'Link added',
  'link.refresh_github': 'GitHub status refreshed',
  'linear.task_waiting': 'Linear moved the imported task to Waiting',
  'linear.mirror_created': 'Linear issue imported',
  'connection.consent': 'Connection authorized',
  'connection.retry': 'Connection retried',
  'autonomy.update': 'Automation policy changed',
  'workspace.restore': 'Workspace restored',
  'legacy_import.apply': 'Klaxon v1 data imported',
  'block.continue': 'Scheduled another block for unfinished work',
};

export function activityLabel(action: string) {
  if (actionLabels[action]) return actionLabels[action];
  const words = action.replaceAll('_', ' ').split('.').join(' · ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function activityIcon(action: string, origin: string): IconName {
  if (action.startsWith('planning.') || origin === 'mcp' || origin === 'api') return 'spark';
  if (action.startsWith('linear.')) return 'layers';
  if (action.includes('github')) return 'github';
  if (action.startsWith('reminder.')) return 'reminder';
  if (action.startsWith('capture.')) return 'capture';
  if (action.startsWith('connection.') || action.startsWith('link.')) return 'link';
  return 'activity';
}
