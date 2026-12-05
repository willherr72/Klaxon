/**
 * Outside links in the native app. Its window only navigates within the app, so a link that would
 * open a new tab, or a window.open call, otherwise does nothing. Hand https:// addresses to the
 * system browser instead. Native code checks each address again before opening it.
 */

/** The address to hand to the browser, or undefined when the link must stay in the page. */
export function externalHttpsUrl(href: string) {
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.origin === location.origin) return undefined;
  return url.href;
}

export function installExternalLinks(open: (url: string) => Promise<unknown>) {
  function hand(url: string) {
    void (async () => open(url))().catch(() => {
      // An address the native side declines, or no browser, leaves the page as it is.
    });
  }

  // One listener for every page, before any page's own handlers see the click.
  document.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0) return;
    const start = event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null;
    const anchor = start?.closest('a[href]');
    if (!(anchor instanceof HTMLAnchorElement) || anchor.target.toLowerCase() !== '_blank') return;
    const url = externalHttpsUrl(anchor.href);
    if (!url) return;
    event.preventDefault();
    hand(url);
  }, true);

  const windowOpen = window.open;
  window.open = function (url?: string | URL, target?: string, features?: string) {
    const external = url === undefined ? undefined : externalHttpsUrl(String(url));
    if (!external) return windowOpen.call(window, url, target, features);
    hand(external);
    // Like a pop-up opened with noopener: the caller gets no handle to the new window.
    return null;
  };
}
