import type { IconName } from '../ui/icons';

/** Plain-language names for activity events. Unknown actions fall back to a readable form of the action key. */
const actionLabels: Record<string, string> = {
  'task.create': 'Task created',
  'task.update': 'Task updated',
  'task.reorder': 'Task order changed',
  'step.create': 'Step added',
  'step.update': 'Step updated',
  'step.complete': 'Step completed',
  'step.move': 'Step moved',
  'step.delete': 'Step deleted',
  'project.create': 'Project created',
  'project.update': 'Project updated',
  'project.archive': 'Project archived',
  'project.restore': 'Project restored',
  'lane.create': 'Lane added',
  'capture.create': 'Thought captured',
  'capture.update': 'Thought edited',
  'capture.promote': 'Thought turned into a task',
  'capture.archive': 'Thought archived',
  'dayNote.save': 'Note edited',
  'dayNote.writeSection': 'Note section written',
  'reminder.create': 'Reminder created',
  'reminder.update': 'Reminder updated',
  'reminder.activate': 'Reminder activated',
  'reminder.remove': 'Reminder removed',
  'delivery.register': 'Browser enrolled for reminders',
  'delivery.revoke': 'Browser removed from reminders',
  'planning.preview': 'Plan proposed',
  'planning.apply': 'Daily plan updated',
  'planning.approve': 'Plan approved',
  'planning.reject': 'Plan declined',
  'planning.publishBriefing': 'Day briefing published',
  'planning.carryForward': 'Task carried to a later day',
  'planning.setPlannedDate': 'Task moved to another day',
  'deadline.propose': 'Deadline changes suggested',
  'deadline.change': 'Deadline changed from a suggestion',
  'deadline.set': 'Deadline changed as instructed',
  'link.assign': 'Automatic T3 assignment reserved',
  'link.tracking': 'T3 work tracking changed',
  'link.add': 'Link added',
  'link.refresh_github': 'GitHub status refreshed',
  'github.pr_discovered': 'GitHub pull request imported',
  'linear.task_waiting': 'Linear moved the imported task to Waiting',
  'linear.task_status': 'Linear changed the task status',
  'linear.status_updated': 'Linear issue status updated',
  'linear.status_failed': 'Linear issue status not updated',
  'connection.setLinearStatusSync': 'Linear status sync changed',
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
  if (action.startsWith('reminder.') || action.startsWith('delivery.')) return 'reminder';
  if (action.startsWith('project.') || action.startsWith('lane.')) return 'folder';
  if (action.startsWith('step.')) return 'list';
  if (action.startsWith('capture.')) return 'capture';
  if (action.startsWith('connection.') || action.startsWith('link.')) return 'link';
  return 'activity';
}
