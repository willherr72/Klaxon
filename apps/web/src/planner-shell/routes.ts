export const routeLabels = {
  board: 'Board',
  today: 'Today',
  inbox: 'Inbox',
  upcoming: 'Upcoming',
  calendar: 'Calendar',
  projects: 'Projects',
  waiting: 'Waiting',
  pullRequests: 'Pull requests',
  capture: 'Thoughts',
  dayNotes: 'Day notes',
  activity: 'Activity',
  reminders: 'Reminders',
  dot: 'Dot',
  settings: 'Settings',
} as const;

export type PlannerRoute = keyof typeof routeLabels;

export interface PlannerDestination {
  id: PlannerRoute;
  href: string;
}
