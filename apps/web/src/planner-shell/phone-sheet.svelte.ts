/**
 * Phones open the day's schedule and the backlog as sheets over the Board.
 * The shell's bottom bar asks for one here; the Board opens it once it is on screen.
 */
export type PhoneSheet = 'calendar' | 'backlog';

export const phoneSheet = $state<{ request?: PhoneSheet }>({});
