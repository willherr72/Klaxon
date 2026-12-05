<script lang="ts">
  /** The calendar an imported event came from, as people know it. */
  const sourceNames: Record<string, string> = { outlook: 'Outlook', ical: 'Google Calendar' };
  const sourceName = (provider: string) => sourceNames[provider] ?? provider;
  import { tick } from 'svelte';
  import { bareClock } from '../board/board-contract';
  import { taskHref } from '../planner-route';
  import Icon from '../ui/Icon.svelte';
  import WeekStrip from '../ui/WeekStrip.svelte';
  import { addDays, height, hourHeight, hourMs, labelDate, minuteMs, overlaps, smallPeriod, type CalendarClock } from './calendar-clock';
  import { calendarEventLabels, isClosedTaskBlock, isElapsedTaskBlock, type Block, type CalendarRange, type Event, type Interval } from './calendar-contract';

  /**
   * The computer's calendar grid, in the look of the phone calendar: the week strip over one column per shown day,
   * each an hour grid with a now line. Every day is drawn by elapsed time from its own midnight, so a day with a
   * repeated or missing hour is 25 or 23 hours tall and nothing on it is misplaced.
   */
  type Item = { kind: 'block'; value: Block } | { kind: 'event'; value: Event };
  type Positioned = Item & { top: number; size: number; lane: number; laneCount: number };
  let { range, dates, clock, now, selectedDate, today, marked, disabled, choosing, chosen, outline, onSelectDate, onOpenTask, onEdit, onDrag,
    onEndDrag, onHover, onDrop, onChoose }: {
    range: CalendarRange;
    /** The days to draw, in order: one day, or the week. */
    dates: string[];
    clock: CalendarClock; now: number; selectedDate: string; today: string;
    /** Days of the week strip that get a dot. */
    marked?: ReadonlySet<string>;
    disabled: boolean;
    /** A time block is being placed: a click on a day gives it that time, even while the rest of the grid is held still. */
    choosing: boolean;
    /** The block whose editor is open. */
    chosen?: string;
    /** Where the block being placed or dragged would go. */
    outline?: Interval;
    onSelectDate: (date: string) => void; onOpenTask: (event: MouseEvent, publicId: string) => void;
    onEdit: (block: Block, opener: HTMLElement | null) => void;
    onDrag: (event: DragEvent, block: Block, mode: 'move' | 'resize') => void;
    onEndDrag: () => void;
    /** The pointer is over a day while something is dragged; `undefined` when it leaves. */
    onHover: (event: DragEvent | undefined, day: Interval) => void;
    onDrop: (event: DragEvent, day: Interval) => void;
    onChoose: (event: MouseEvent, day: Interval) => void;
  } = $props();

  /** A short item still gets room for one line of text. */
  const shortest = 20;
  // The now line is presentation only; it advances on its own minute timer.
  let nowLine = $state(Date.now());
  let scrollBox: HTMLDivElement;
  const timeFormat = $derived(new Intl.DateTimeFormat('en-US', { timeZone: range.timezone, hour: 'numeric', minute: '2-digit' }));
  const lower = smallPeriod;
  const between = (item: Interval) => smallPeriod(clock.intervalLabel(item));

  const columns = $derived(dates.flatMap(date => {
    const startAt = clock.midnight(date);
    const endAt = clock.midnight(addDays(date, 1));
    if (startAt === undefined || endAt === undefined || endAt <= startAt) return [];
    const interval = { startAt, endAt };
    const marks = Array.from({ length: Math.max(0, Math.ceil((endAt - startAt) / hourMs)) }, (_, index) => startAt + index * hourMs);
    const names = marks.map(mark => clock.hourLabel(mark));
    // "9 am" on the hour. An hour that comes twice, when clocks turn back, names its zone both times.
    const hours = marks.map((mark, index) => ({ top: height(mark - startAt),
      label: lower(names.indexOf(names[index]) !== names.lastIndexOf(names[index]) ? clock.label(mark) : names[index]) }));
    const timed = layout([
      ...range.blocks.map(value => ({ kind: 'block' as const, value })),
      ...range.events.filter(event => !event.allDay).map(value => ({ kind: 'event' as const, value })),
    ], interval);
    return [{ date, interval, hours, timed, allDay: range.events.filter(event => event.allDay && overlaps(event, interval)),
      regular: endAt - startAt === 24 * hourMs }];
  }));
  /** One set of hour labels serves the days that share it. A day whose clock changes draws its own. */
  const gutter = $derived(columns[0]?.hours ?? []);
  const sameHours = (hours: typeof gutter) => hours.length === gutter.length && hours.every((hour, index) => hour.label === gutter[index].label);
  const anyAllDay = $derived(columns.some(column => column.allDay.length));

  $effect(() => {
    const timer = window.setInterval(() => { nowLine = Date.now(); }, minuteMs);
    return () => window.clearInterval(timer);
  });

  // A new week, or another number of days, opens on the working morning with the chosen day in view.
  $effect(() => {
    void dates[0];
    void dates.length;
    let active = true;
    void tick().then(() => {
      if (!active || !scrollBox) return;
      scrollBox.scrollTop = 7 * hourHeight;
      const day = scrollBox.querySelector<HTMLElement>(`[data-calendar-date="${selectedDate}"]`);
      const first = scrollBox.querySelector<HTMLElement>('[data-calendar-date]');
      scrollBox.scrollLeft = day && first ? day.offsetLeft - first.offsetLeft : 0;
    });
    return () => { active = false; };
  });

  /** Places a day's items side by side where they overlap, so an overbooked hour shows all of them. */
  function layout(items: Item[], day: Interval) {
    const sorted = items.filter(({ value }) => overlaps(value, day))
      .sort((a, b) => a.value.startAt - b.value.startAt || b.value.endAt - a.value.endAt);
    const placed: Positioned[] = [];
    const minimum = shortest / hourHeight * hourMs;
    let laneEnds: number[] = [];
    let group: Positioned[] = [];
    let groupEnd = day.startAt;
    for (const item of sorted) {
      const startAt = Math.max(item.value.startAt, day.startAt);
      const endAt = Math.min(item.value.endAt, day.endAt);
      const visualEnd = Math.max(endAt, startAt + minimum);
      if (startAt >= groupEnd) {
        for (const member of group) member.laneCount = laneEnds.length;
        laneEnds = [];
        group = [];
      }
      const free = laneEnds.findIndex(end => end <= startAt);
      const lane = free < 0 ? laneEnds.length : free;
      laneEnds[lane] = visualEnd;
      groupEnd = Math.max(groupEnd, visualEnd);
      const positioned = { ...item, top: height(startAt - day.startAt), size: height(endAt - startAt), lane, laneCount: 1 };
      group.push(positioned);
      placed.push(positioned);
    }
    for (const member of group) member.laneCount = laneEnds.length;
    return placed;
  }

  function blockTitle(block: Block) { return block.title ?? block.taskTitle ?? 'Time block'; }

  /** "9:30 – 11:00" on an ordinary day. Across midnight, or on a day whose clock changes, the full dated form. */
  function span(item: Interval, regular: boolean) {
    const sameDay = clock.date(item.startAt) === clock.date(Math.max(item.startAt, item.endAt - 1));
    return regular && sameDay ? `${bareClock(timeFormat, item.startAt)} – ${bareClock(timeFormat, item.endAt)}` : between(item);
  }

  function place(item: { top: number; size: number; lane: number; laneCount: number }) {
    return `inset-block-start: ${item.top + 1}px; block-size: ${Math.max(shortest, item.size - 2)}px; `
      + `inset-inline-start: calc(var(--cald-inset) + (100% - var(--cald-inset) - var(--cald-end)) * ${item.lane / item.laneCount}); `
      + `inline-size: calc((100% - var(--cald-inset) - var(--cald-end)) / ${item.laneCount} - ${item.laneCount > 1 ? 2 : 0}px)`;
  }

  function acceptDrag(event: DragEvent, day: Interval) {
    if (disabled || !event.dataTransfer?.types.includes('application/x-klaxon-calendar')) return;
    event.preventDefault();
    onHover(event, day);
  }

  function clicked(event: MouseEvent, day: Interval) {
    if (!choosing || (event.target as HTMLElement).closest('.cald-item')) return;
    onChoose(event, day);
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users can focus the scrollable calendar.) -->
<div class="cald" role="region" aria-label={dates.length === 1 ? 'Day calendar' : 'Week calendar'} tabindex="0" bind:this={scrollBox}>
  <div class="cald-sheet" data-days={dates.length} style:--cald-days={columns.length}>
    <div class="cald-head">
      <div class="cald-corner"></div>
      <div class="cald-strip">
        <WeekStrip selected={selectedDate} {today} {marked} label="Days of this week" markedLabel="has meetings or time blocks" onSelect={onSelectDate} />
      </div>
      {#if !columns.some(column => column.timed.length || column.allDay.length)}
        <div class="cald-corner"></div>
        <p class="cald-empty">{columns.length > 1 ? 'Nothing scheduled this week.' : 'Nothing scheduled.'}</p>
      {/if}
      {#if anyAllDay}
        <div class="cald-corner cald-allday-label" aria-hidden="true">All day</div>
        <div class="cald-allday">
          {#each columns as column (column.date)}
            <ul aria-label={'All day, ' + labelDate(column.date)}>
              {#each column.allDay as event (event.publicId)}
                {@const display = calendarEventLabels(event)}
                <li data-quiet={event.availability === 'free' || event.availability === 'working_elsewhere' || undefined}
                  title={`${display.label} · All day · ${sourceName(event.provider)}${display.statusLabel ? ' · ' + display.statusLabel : ''}`}>
                  {display.label}<span class="kp-sr">, all day, {sourceName(event.provider)}{display.statusLabel ? ', ' + display.statusLabel : ''}</span>
                </li>
              {/each}
            </ul>
          {/each}
        </div>
      {/if}
    </div>
    <div class="cald-body">
      <div class="cald-gutter" aria-hidden="true">
        {#each gutter as hour (hour.top)}<span style:inset-block-start={`${hour.top}px`}>{hour.label}</span>{/each}
      </div>
      {#each columns as column (column.date)}
        {@const ownHours = !sameHours(column.hours)}
        <section class="cald-day" aria-label={labelDate(column.date)} data-calendar-date={column.date}
          data-own-hours={!ownHours ? undefined : column.hours.some(hour => hour.label.length > 8) ? 'long' : 'short'}
          data-selected={dates.length > 1 && column.date === selectedDate || undefined} data-today={column.date === today || undefined}>
          <!-- A click on a day is a pointer shortcut for the Start field of the open editor, which the keyboard uses. -->
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
          <div class="cald-timeline" class:cald-target={choosing} role="group" aria-label={'Timeline for ' + labelDate(column.date)}
            style:block-size={`${height(column.interval.endAt - column.interval.startAt)}px`}
            ondragover={event => acceptDrag(event, column.interval)} ondragleave={() => onHover(undefined, column.interval)}
            ondrop={event => onDrop(event, column.interval)} onclick={event => clicked(event, column.interval)}>
            {#each column.hours as hour (hour.top)}
              <div class="cald-hour" style:inset-block-start={`${hour.top}px`} aria-hidden="true">{#if ownHours}<span>{hour.label}</span>{/if}</div>
            {/each}
            <ul class="cald-items">
              {#each column.timed as item (`${item.kind}:${item.value.publicId}`)}
                {@const tall = item.size >= 0.6 * hourHeight}
                {#if item.kind === 'block'}
                  {@const block = item.value}
                  {@const title = blockTitle(block)}
                  {@const closed = isClosedTaskBlock(block)}
                  {@const draggable = !disabled && !block.locked && !closed && !isElapsedTaskBlock(block, now) && block.startAt >= column.interval.startAt}
                  {@const detail = [block.taskPublicId ? 'Time block' : 'Reserved', block.locked ? 'Locked' : '', block.origin !== 'manual' ? 'Planned' : '']
                    .filter(Boolean).join(' · ')}
                  <li class="cald-item" data-kind="block" data-locked={block.locked || undefined} data-chosen={chosen === block.publicId || undefined}
                    style={place(item)}>
                    <!-- The Edit button beside it is the keyboard's way in; the block itself takes the click and the drag. -->
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <div class="cald-block" role="group" aria-label={title} title={`${title} · ${between(block)}`} class:cald-drag={draggable} {draggable}
                      ondragstart={event => draggable ? onDrag(event, block, 'move') : event.preventDefault()} ondragend={onEndDrag}
                      onclick={event => { if (!disabled && !closed && !(event.target as HTMLElement).closest('a')) onEdit(block, event.currentTarget.nextElementSibling as HTMLElement | null); }}>
                      {#if closed && block.taskPublicId}
                        {@const id = block.taskPublicId}
                        <a href={taskHref(id)} draggable="false" onclick={event => onOpenTask(event, id)}>{title}</a>
                      {:else}
                        <b>{title}</b>
                      {/if}
                      {#if tall}<small>{#if block.locked}<Icon name="lock" />{/if}{span(block, column.regular)} · {detail}</small>{/if}
                      <span class="kp-sr">{between(block)}, {detail}</span>
                    </div>
                    {#if !closed}
                      <button class="cald-edit" type="button" disabled={disabled} aria-label={'Edit block: ' + title}
                        onclick={event => onEdit(block, event.currentTarget)}><Icon name="more" /></button>
                      {#if draggable}
                        <span class="cald-resize" role="img" aria-label={'Drag to resize ' + title} draggable="true"
                          ondragstart={event => onDrag(event, block, 'resize')} ondragend={onEndDrag}></span>
                      {/if}
                    {/if}
                  </li>
                {:else}
                  {@const event = item.value}
                  {@const display = calendarEventLabels(event)}
                  {@const anonymous = event.availability === 'busy' && !event.title}
                  {@const source = [sourceName(event.provider), anonymous ? 'Private meeting' : display.statusLabel ?? ''].filter(Boolean).join(' · ')}
                  <li class="cald-item" data-kind={anonymous ? 'busy' : 'event'} style={place(item)}
                    data-quiet={event.availability === 'free' || event.availability === 'working_elsewhere' || undefined}
                    title={`${display.label} · ${between(event)}`}>
                    <div class="cald-meeting">
                      <b>{display.label}</b>
                      {#if tall}<small>{span(event, column.regular)} · {source}</small>{/if}
                      <span class="kp-sr">{between(event)}, {source}</span>
                    </div>
                  </li>
                {/if}
              {/each}
            </ul>
            {#if outline && overlaps(outline, column.interval)}
              {@const startAt = Math.max(outline.startAt, column.interval.startAt)}
              <div class="cald-outline" aria-hidden="true" style:inset-block-start={`${height(startAt - column.interval.startAt)}px`}
                style:block-size={`${Math.max(shortest, height(Math.min(outline.endAt, column.interval.endAt) - startAt))}px`}></div>
            {/if}
            {#if nowLine >= column.interval.startAt && nowLine < column.interval.endAt}
              <div class="cald-now" role="img" aria-label={`Now, ${lower(timeFormat.format(nowLine))}`}
                style:inset-block-start={`${height(nowLine - column.interval.startAt)}px`}></div>
            {/if}
          </div>
        </section>
      {/each}
    </div>
  </div>
</div>

<style>
  .cald { --cald-gutter: 48px; --cald-inset: 4px; --cald-end: 8px; position: relative; min-inline-size: 0; min-block-size: 0; overflow: auto;
    overscroll-behavior: contain; border-radius: 8px; }
  .cald:focus-visible { outline-offset: -2px; }
  .cald-sheet { display: flex; flex-direction: column; min-inline-size: calc(var(--cald-gutter) + var(--cald-days) * var(--cald-day-min, 0px)); }
  /* A week keeps each day wide enough to read; a narrow window scrolls the days sideways under the strip. */
  .cald-sheet:not([data-days='1']) { --cald-day-min: 124px; }

  /* The week strip stays in view while the hours scroll, and lines up with the day columns under it. */
  .cald-head { position: sticky; inset-block-start: 0; z-index: 5; display: grid; grid-template-columns: var(--cald-gutter) minmax(0, 1fr);
    padding-block-end: 8px; background: var(--planner-background); }
  .cald-corner { position: sticky; inset-inline-start: 0; }
  .cald-strip :global(.kp-week) { margin-inline: 0; }
  .cald-empty { margin: 0; padding: 6px var(--cald-end) 0 var(--cald-inset); color: var(--planner-text-muted); font-size: 13px; line-height: 20px; }
  .cald-allday-label { align-self: center; padding-inline-end: 8px; color: var(--planner-text-muted); font-size: 11px; line-height: 12px; text-align: end; }
  .cald-allday { display: grid; grid-template-columns: repeat(var(--cald-days), minmax(0, 1fr)); padding-block-start: 6px; }
  .cald-allday ul { display: flex; flex-direction: column; gap: 2px; min-inline-size: 0; margin: 0; padding: 0 var(--cald-end) 0 var(--cald-inset); list-style: none; }
  .cald-allday li { overflow: hidden; padding: 2px 8px; border-radius: 4px; background: var(--planner-hover); font-size: 12px; line-height: 16px;
    text-overflow: ellipsis; white-space: nowrap; }
  .cald-allday li[data-quiet] { background: transparent; box-shadow: inset 0 0 0 1px var(--planner-border); color: var(--planner-text-secondary); }

  .cald-body { position: relative; display: grid; grid-template-columns: var(--cald-gutter) repeat(var(--cald-days), minmax(var(--cald-day-min, 0px), 1fr));
    padding-block: 6px 12px; }
  .cald-gutter { position: sticky; inset-inline-start: 0; z-index: 4; background: var(--planner-background); }
  .cald-gutter span, .cald-hour span { position: absolute; inset-inline: 0 8px; color: var(--planner-text-muted); font-size: 11px; line-height: 12px;
    text-align: end; white-space: nowrap; transform: translateY(-6px); font-variant-numeric: tabular-nums; }
  .cald-day { min-inline-size: 0; }
  .cald-day + .cald-day { border-inline-start: 1px solid var(--kp-faint); }
  .cald-day[data-selected] { background: color-mix(in srgb, var(--planner-hover) 40%, transparent); }
  .cald-timeline { position: relative; }
  .cald-target { cursor: copy; }
  .cald-hour { position: absolute; inset-inline: 0; border-block-start: 1px solid var(--kp-faint); pointer-events: none; }
  /* A day whose clock changes names its own hours, at its leading edge, and keeps its items clear of them. */
  .cald-day[data-own-hours] { --cald-inset: 50px; }
  .cald-day[data-own-hours='long'] { --cald-inset: 78px; }
  .cald-hour span { inset-inline: 4px auto; text-align: start; }

  .cald-items { margin: 0; padding: 0; list-style: none; }
  .cald-item { position: absolute; box-sizing: border-box; overflow: hidden; padding: 0; border-inline-start: 3px solid var(--planner-progress);
    border-radius: 6px; background: light-dark(#e4eefc, #1c2a3f); color: var(--planner-text); font-size: 12px; line-height: 16px; }
  .cald-item[data-kind='block'] { border-color: var(--planner-accent); background: var(--planner-surface-active); }
  .cald-item[data-kind='busy'] { border-color: var(--planner-text-muted); color: var(--planner-text-secondary);
    background: repeating-linear-gradient(135deg, var(--planner-hover) 0 6px, transparent 6px 12px); }
  .cald-item[data-quiet] { border-inline-start-style: dashed; background: var(--planner-background); box-shadow: inset 0 0 0 1px var(--planner-border);
    color: var(--planner-text-secondary); }
  .cald-item[data-chosen] { outline: 2px solid var(--planner-accent); outline-offset: 1px; z-index: 2; }
  .cald-item:focus-within { z-index: 3; }
  .cald-item :is(b, a) { display: block; overflow: hidden; color: inherit; font-weight: 400; text-decoration: none; text-overflow: ellipsis; white-space: nowrap; }
  .cald-item a:is(:hover, :focus-visible) { text-decoration: underline; }
  .cald-item small { display: flex; align-items: center; gap: 4px; overflow: hidden; color: var(--planner-text-secondary); font-size: 11px; line-height: 16px;
    text-overflow: ellipsis; white-space: nowrap; }
  .cald-item small :global(.k-icon) { inline-size: 10px; block-size: 10px; stroke-width: 2; }
  .cald-block, .cald-meeting { box-sizing: border-box; block-size: 100%; padding: 3px 8px; }
  .cald-block { cursor: pointer; }
  .cald-drag { cursor: grab; }
  /* The Edit button: always there for the keyboard, drawn when the block is pointed at or focused. */
  .cald .cald-edit { position: absolute; inset-block-start: 1px; inset-inline-end: 1px; display: inline-flex; align-items: center; justify-content: center;
    inline-size: 20px; block-size: 18px; min-block-size: 0; padding: 0; border: 0; border-radius: 4px; background: var(--planner-surface-active);
    color: var(--planner-text-secondary); opacity: 0; cursor: pointer; }
  .cald .cald-edit :global(.k-icon) { inline-size: 14px; block-size: 14px; }
  .cald-item:hover .cald-edit, .cald .cald-edit:focus-visible { opacity: 1; }
  /* Held still while an editor is open: the shell draws disabled buttons at full strength, which would show every one of them. */
  .cald.cald.cald .cald-edit:disabled { background: var(--planner-surface-active); opacity: 0; }
  /* Several items side by side in a narrow day: less padding, and the title alone. */
  .cald-item { container-type: inline-size; }
  @container (max-width: 72px) {
    .cald-block, .cald-meeting { padding-inline: 4px; }
    .cald-item small { display: none; }
  }
  .cald-resize { position: absolute; inset: auto 0 0; display: grid; block-size: 7px; place-items: center; cursor: ns-resize; }
  .cald-resize::before { content: ''; inline-size: 16px; border-block-start: 2px solid transparent; border-radius: 1px; }
  .cald-item:is(:hover, :focus-within) .cald-resize::before { border-block-start-color: var(--planner-accent); }
  .cald-outline { position: absolute; inset-inline: var(--cald-inset) var(--cald-end); z-index: 3; box-sizing: border-box; border: 1.5px dashed var(--planner-accent);
    border-radius: 6px; background: color-mix(in srgb, var(--planner-accent) 12%, transparent); pointer-events: none; }
  .cald-now { position: absolute; inset-inline: 0; z-index: 3; block-size: 2px; background: var(--planner-error); pointer-events: none; }
  .cald-now::before { content: ''; position: absolute; inset-inline-start: -4px; inset-block-start: -4px; inline-size: 10px; block-size: 10px;
    border-radius: 50%; background: var(--planner-error); }

  @media (forced-colors: active) {
    .cald-item, .cald-allday li { border: 1px solid CanvasText; border-inline-start-width: 3px; }
    .cald-now, .cald-now::before { background: Highlight; }
  }
</style>
