/**
 * Phones open the day's schedule, the backlog and Dot's plan as sheets over the Board.
 * The shell's bottom bar asks for one here; the Board opens it once it is on screen.
 */
export type PhoneSheet = 'calendar' | 'backlog' | 'dot';

export const phoneSheet = $state<{ request?: PhoneSheet }>({});
