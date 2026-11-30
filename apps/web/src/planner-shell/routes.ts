export const routeLabels = {
  today: 'Today',
  inbox: 'Tasks',
  upcoming: 'Upcoming',
  calendar: 'Calendar',
  projects: 'Projects',
  waiting: 'Waiting',
  capture: 'Capture',
  dayNotes: 'Day notes',
  activity: 'Activity',
  reminders: 'Reminders',
  settings: 'Settings',
} as const;

export type PlannerRoute = keyof typeof routeLabels;

export interface PlannerDestination {
  id: PlannerRoute;
  href: string;
}
