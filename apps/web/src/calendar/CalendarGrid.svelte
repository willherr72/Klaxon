<script lang="ts">
  import { tick } from 'svelte';
  import { taskHref } from '../planner-route';
  import Icon from '../ui/Icon.svelte';
  import { addDays, height, hourHeight, hourMs, labelDate, minuteMs, overlaps, type CalendarClock } from './calendar-clock';
  import { calendarEventLabels, isClosedTaskBlock, isElapsedTaskBlock, type Block, type CalendarMode, type CalendarRange, type Event, type Interval } from './calendar-contract';

  type Item = { kind: 'block'; value: Block } | { kind: 'event'; value: Event };
  type Positioned = Item & { top: number; size: number; lane: number; laneCount: number; compact: boolean };
  let { range, mode, clock, now, selectedDate, disabled, onSelectDate, onOpenTask, onEdit, onDrag, onEndDrag, onDrop }: {
    range: CalendarRange; mode: CalendarMode; clock: CalendarClock; now: number; selectedDate: string; disabled: boolean;
    onSelectDate: (date: string) => void; onOpenTask: (event: MouseEvent, publicId: string) => void;
    onEdit: (block: Block, event: MouseEvent) => void;
    onDrag: (event: DragEvent, block: Block, mode: 'move' | 'resize') => void;
    onEndDrag: () => void;
    onDrop: (event: DragEvent, day: Interval) => void;
  } = $props();

  // The now line is presentation only; it advances on its own minute timer.
  let nowLine = $state(Date.now());
  let scrollBox: HTMLDivElement;
  const firstDate = $derived(range.localDate);
  const today = $derived(clock.date(nowLine));
  const days = $derived.by(() => Array.from({ length: mode === 'day' ? 1 : 7 }, (_, index) => {
    const date = addDays(range.localDate, index);
    const startAt = index === 0 ? range.startAt : clock.midnight(date);
    const endAt = index === (mode === 'day' ? 0 : 6) ? range.endAt : clock.midnight(addDays(date, 1));
    if (startAt === undefined || endAt === undefined) return [];
    const interval = { startAt, endAt };
    const allDay = range.events.filter(event => event.allDay && overlaps(event, interval));
    const items: Item[] = [
      ...range.blocks.map(value => ({ kind: 'block' as const, value })),
      ...range.events.filter(event => !event.allDay).map(value => ({ kind: 'event' as const, value })),
    ];
    const hours = Array.from({ length: Math.max(0, Math.ceil((endAt - startAt) / hourMs)) }, (_, i) => startAt + i * hourMs);
    const repeatedHours = new Set(hours.map(hour => clock.hourLabel(hour)).filter((label, i, labels) => labels.indexOf(label) !== i));
    const timed = layout(items, interval);
    const blocks = timed.filter(item => item.kind === 'block').length;
    const events = timed.length - blocks + allDay.length;
    return [{ date, interval, allDay, timed, hours, repeatedHours, events, blocks }];
  }).flat());

  $effect(() => {
    const timer = window.setInterval(() => { nowLine = Date.now(); }, minuteMs);
    return () => window.clearInterval(timer);
  });

  $effect(() => {
    const date = firstDate;
    const displayMode = mode;
    let active = true;
    void tick().then(() => {
      if (!active || !scrollBox) return;
      scrollBox.scrollTop = 7 * hourHeight;
      if (displayMode === 'day') scrollBox.scrollLeft = 0;
      else {
        const grid = scrollBox.querySelector<HTMLElement>('[data-calendar-date="' + selectedDate + '"]');
        const first = scrollBox.querySelector<HTMLElement>('[data-calendar-date="' + date + '"]');
        if (grid && first) scrollBox.scrollLeft = grid.offsetLeft - first.offsetLeft;
      }
    });
    return () => { active = false; };
  });

  function layout(items: Item[], day: Interval) {
    const sorted = items.filter(({ value }) => overlaps(value, day))
      .sort((a, b) => a.value.startAt - b.value.startAt || b.value.endAt - a.value.endAt);
    const placed: Positioned[] = [];
    // Leave visual space for the compact controls, including very short blocks.
    const minimum = 35 * minuteMs;
    let laneEnds: number[] = [];
    let group: Positioned[] = [];
    let groupEnd = day.startAt;
    for (const item of sorted) {
      const startAt = Math.max(item.value.startAt, day.startAt);
      const endAt = Math.min(item.value.endAt, day.endAt);
      const visualEnd = Math.max(endAt, startAt + minimum);
      if (startAt >= groupEnd) {
        for (const item of group) item.laneCount = laneEnds.length;
        laneEnds = [];
        group = [];
      }
      const free = laneEnds.findIndex(end => end <= startAt);
      const lane = free < 0 ? laneEnds.length : free;
      laneEnds[lane] = visualEnd;
      groupEnd = Math.max(groupEnd, visualEnd);
      const positioned = { ...item, top: height(startAt - day.startAt), size: height(endAt - startAt), lane, laneCount: 1,
        compact: endAt - startAt < 45 * minuteMs };
      group.push(positioned);
      placed.push(positioned);
    }
    for (const item of group) item.laneCount = laneEnds.length;
    return placed;
  }

  function blockTitle(block: Block) { return block.title ?? block.taskTitle ?? 'Time block'; }

  function plural(count: number, word: string) { return `${count} ${word}${count === 1 ? '' : 's'}`; }

  function acceptDrag(event: DragEvent) {
    if (!disabled && event.dataTransfer?.types.includes('application/x-klaxon-calendar')) event.preventDefault();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users can focus the scrollable calendar.) -->
<div class="calendar-grid" role="region" aria-label={mode === 'day' ? 'Day calendar' : 'Week calendar'} tabindex="0" bind:this={scrollBox}>
  <div class="calendar-columns" class:calendar-week={mode === 'week'}>
    {#each days as day (day.date)}
      <section class="calendar-day" aria-label={labelDate(day.date)} data-calendar-date={day.date}
        data-selected={mode === 'week' && day.date === selectedDate || undefined} data-today={day.date === today || undefined}>
        <header class="calendar-day-header">
          <div class="calendar-day-title">
            <h3>{labelDate(day.date)}</h3>
            {#if mode === 'week'}
              <button type="button" class="calendar-day-select" aria-pressed={day.date === selectedDate} disabled={disabled}
                aria-label={'Plan ' + labelDate(day.date)} onclick={() => onSelectDate(day.date)}>{day.date === selectedDate ? 'Selected' : 'Select day'}</button>
            {/if}
            {#if mode === 'day' || !(day.events || day.blocks)}
              <span class="calendar-day-summary">{day.events || day.blocks ? plural(day.events, 'event') + ' · ' + plural(day.blocks, 'block') : 'Nothing scheduled'}</span>
            {/if}
          </div>
          {#each day.allDay as event (event.publicId)}
            {@const display = calendarEventLabels(event)}
            <div class="calendar-all-day" class:calendar-event-muted={event.availability === 'free' || event.availability === 'working_elsewhere'}>
              <strong>{display.label}</strong> <small>All day · {event.provider === 'outlook' ? 'Outlook' : event.provider}{display.statusLabel ? ' · ' + display.statusLabel : ''}</small>
            </div>
          {/each}
        </header>
        <div class="calendar-timeline" role="group" aria-label={'Timeline for ' + labelDate(day.date)}
          style:--timeline-height={`${height(day.interval.endAt - day.interval.startAt)}px`}
          ondragover={acceptDrag} ondrop={event => onDrop(event, day.interval)}>
          {#each day.hours as hour (hour)}
            {@const hourText = clock.hourLabel(hour)}
            <div class="calendar-hour" style:--hour-top={`${height(hour - day.interval.startAt)}px`} aria-hidden="true">
              <span>{day.repeatedHours.has(hourText) ? clock.label(hour) : hourText}</span><i></i>
            </div>
          {/each}
          {#each day.timed as item (`${item.kind}:${item.value.publicId}`)}
            <div class="calendar-timed" class:calendar-external={item.kind === 'event'}
              data-kind={item.kind === 'event' ? 'event' : item.value.taskPublicId ? 'focus' : 'reserved'}
              data-compact={item.compact || undefined} data-locked={item.kind === 'block' && item.value.locked || undefined}
              class:calendar-event-muted={item.kind === 'event' && (item.value.availability === 'free' || item.value.availability === 'working_elsewhere')}
              style:--item-top={`${item.top}px`} style:--item-height={`${item.size}px`}
              style:--item-left={`${item.lane / item.laneCount * 100}%`} style:--item-width={`${100 / item.laneCount}%`}>
              {#if item.kind === 'block'}
                {@const block = item.value}
                {@const title = blockTitle(block)}
                {@const draggable = !disabled && !block.locked && !isClosedTaskBlock(block) && !isElapsedTaskBlock(block, now) && block.startAt >= day.interval.startAt}
                <div class="calendar-item-content" role="group" aria-label={title} title={title + ' · ' + clock.intervalLabel(block)} class:calendar-draggable={draggable} {draggable}
                  ondragstart={event => draggable ? onDrag(event, block, 'move') : event.preventDefault()} ondragend={onEndDrag}>
                  <div class="calendar-item-title">
                    {#if block.taskPublicId}
                      {@const id = block.taskPublicId}
                      <a href={taskHref(id)} draggable="false" onclick={event => onOpenTask(event, id)}>{title}</a>
                    {:else}
                      <strong>{title}</strong>
                    {/if}
                    {#if block.locked}<small class="calendar-flag"><Icon name="lock" />Locked</small>{/if}
                    {#if block.origin !== 'manual'}<small class="calendar-flag">Planned</small>{/if}
                  </div>
                  <small class="calendar-item-time">{clock.intervalLabel(block)}</small>
                </div>
                {#if !isClosedTaskBlock(block)}
                  <button class="calendar-edit" type="button" disabled={disabled} aria-label={'Edit block: ' + title}
                    onclick={event => onEdit(block, event)}><Icon name="more" class="calendar-edit-icon" /><span class="calendar-edit-label">Edit</span></button>
                  {#if draggable}
                    <span class="calendar-resize" role="img" aria-label={'Drag to resize ' + title} draggable="true"
                      ondragstart={event => onDrag(event, block, 'resize')} ondragend={onEndDrag}></span>
                  {/if}
                {/if}
              {:else}
                {@const display = calendarEventLabels(item.value)}
                <div class="calendar-item-content" title={display.label + ' · ' + clock.intervalLabel(item.value)}>
                  <div class="calendar-item-title"><strong>{display.label}</strong><Icon name="lock" /></div>
                  <small class="calendar-item-time">{clock.intervalLabel(item.value)} · {item.value.provider === 'outlook' ? 'Outlook' : item.value.provider}{display.statusLabel ? ' · ' + display.statusLabel : ''}</small>
                </div>
              {/if}
            </div>
          {/each}
          {#if nowLine >= day.interval.startAt && nowLine < day.interval.endAt}
            <div class="calendar-now" aria-hidden="true" style:--now-top={`${height(nowLine - day.interval.startAt)}px`}></div>
          {/if}
        </div>
      </section>
    {/each}
  </div>
</div>
