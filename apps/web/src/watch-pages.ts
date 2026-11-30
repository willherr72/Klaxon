type PageOptions = { cursor: string | null; numItems: number; id: number };
export type Page<Row> = { page: Row[]; isDone: boolean; continueCursor: string };
type LivePage<Row> = Page<Row> & { pageStatus?: 'SplitRecommended' | 'SplitRequired' | null };

export function watchPages<Row>(
  pageSize: number,
  subscribe: (options: PageOptions, receive: (page: LivePage<Row>) => void, fail: (error: Error) => void) => () => void,
  update: (rows: Row[], cursor: string | null, loading: boolean) => void,
  onError: (error: unknown) => void,
  initialPages = 1,
) {
  const pages: { cursor: string | null; value?: Page<Row>; stop?: () => void }[] = [];
  let requested = initialPages;
  let queryId = 0;
  let recovering = false;

  function stopFrom(index: number) {
    for (const entry of pages.splice(index)) entry.stop?.();
  }

  function fail(error: unknown) {
    stopFrom(0);
    update([], null, false);
    onError(error);
  }

  function restart(recoveringRange: boolean) {
    stopFrom(0);
    recovering = recoveringRange;
    queryId++;
    watch(null);
  }

  function publish() {
    const tail = pages.at(-1)?.value;
    update(pages.flatMap(entry => entry.value?.page ?? []), tail && !tail.isDone ? tail.continueCursor : null, !tail);
  }

  function watch(cursor: string | null) {
    const index = pages.length;
    const entry: (typeof pages)[number] = { cursor };
    pages.push(entry);
    publish();
    entry.stop = subscribe({ cursor, numItems: pageSize, id: queryId }, page => {
      if (pages[index] !== entry) return;
      if (page.pageStatus === 'SplitRequired' || page.page.length > pageSize) {
        // Convex pins live cursor intervals. Reopen the requested window once
        // if insertions make an interval larger than a user-requested page.
        if (recovering) fail(new Error('Could not recover a bounded page'));
        else restart(true);
        return;
      }
      entry.value = page;
      const next = page.isDone ? null : page.continueCursor;
      if (pages[index + 1] && pages[index + 1].cursor !== next) stopFrom(index + 1);
      const tail = pages.at(-1)?.value;
      if (tail && !tail.isDone && pages.length < requested) watch(tail.continueCursor);
      else {
        if (tail) recovering = false;
        publish();
      }
    }, error => {
      if (pages[index] === entry) fail(error);
    });
  }

  watch(null);
  return {
    get requestedPages() { return requested; },
    stop: () => stopFrom(0),
    restart: () => restart(false),
    loadMore() {
      const tail = pages.at(-1)?.value;
      if (!tail || tail.isDone) return;
      requested = pages.length + 1;
      watch(tail.continueCursor);
    },
  };
}
