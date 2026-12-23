// Hidden flushes use bounded keepalive fetches with auth/context headers. Pagehide and
// beforeunload send queued events via sendBeacon; each beacon is limited to maxBatchSize.
// DOM bindings are injected so this wrapper needs neither globals nor browser storage.

import type { BeaconClient } from '../core/client';

/** The minimal slice of the DOM the wrapper depends on. */
export interface WebBindings {
  document: {
    visibilityState: string;
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  };
  window: {
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  };
  navigator: { sendBeacon(url: string, body: Blob): boolean };
}

/**
 * Wire a BeaconClient to web page-lifecycle events. Returns a cleanup function that removes all
 * listeners. No cookies / localStorage / sessionStorage — sendBeacon covers unload delivery, so
 * the wrapper stays fully storage-free.
 */
export function useBeaconWeb(client: BeaconClient, web: WebBindings): () => void {
  const onVisibilityChange = () => {
    if (web.document.visibilityState === 'hidden') void client.flush();
  };
  const onPageExit = () => {
    client.flushViaBeacon((url, body) =>
      web.navigator.sendBeacon(url, new Blob([body], { type: 'application/json' })),
    );
  };

  web.document.addEventListener('visibilitychange', onVisibilityChange);
  web.window.addEventListener('pagehide', onPageExit);
  web.window.addEventListener('beforeunload', onPageExit);

  return () => {
    web.document.removeEventListener('visibilitychange', onVisibilityChange);
    web.window.removeEventListener('pagehide', onPageExit);
    web.window.removeEventListener('beforeunload', onPageExit);
  };
}

/** The minimal History-API slice the nav wrapper depends on (injected — never globals). */
export interface NavBindings {
  history: {
    pushState(data: unknown, unused: string, url?: string | null): void;
    replaceState(data: unknown, unused: string, url?: string | null): void;
  };
  location: { pathname: string };
  window: {
    addEventListener(type: string, listener: () => void): void;
    removeEventListener(type: string, listener: () => void): void;
  };
}

/** Brands the wrapped pushState so a re-wire of the same history detects it (see useBeaconNav). */
const NAV_PATCHED = Symbol('beaconNavPatched');

/**
 * Wire a BeaconClient to client-side History-API navigation. Emits page_view{path} for the
 * landing path on wire, then on each pushState/replaceState/popstate that CHANGES
 * location.pathname — a same-path change is deduped, so a router's replaceState (or a repeated
 * pushState) never double-counts. Path granularity is pathname-only: a query-string-only
 * navigation (same pathname) does not emit. The page_view rides through client.track → buildBody,
 * which attaches the client's visitorToken at send time, so nav and in-page track() share one
 * anonymous handle (M1). Returns a cleanup that restores the patched history methods and removes
 * the popstate listener. Storage-free — touches ONLY the injected `nav` bindings, never globals
 * and never any storage API. Export path: @pi-innovations/beacon-client/web.
 *
 * Idempotent: a second useBeaconNav on an already-wired history is a no-op (returns a no-op
 * cleanup), so an accidental double-wire — overlapping wires, hot-reload, a StrictMode remount
 * without an intervening cleanup — can't stack the monkey-patch and fire every page_view twice.
 */
export function useBeaconNav(
  client: BeaconClient,
  nav: NavBindings,
  opts: { toPath?: (pathname: string) => string | null } = {},
): () => void {
  // Already wired by an earlier useBeaconNav (its brand survives on the live pushState)? Bail
  // before tracking/patching — re-patching would double the landing view and every nav emit.
  if ((nav.history.pushState as { [NAV_PATCHED]?: true })[NAV_PATCHED]) return () => {};

  const trackPath = (pathname: string) => {
    let path: string | null = pathname;
    try {
      if (opts.toPath) path = opts.toPath(pathname);
    } catch {
      console.error('[beacon] path normalization failed');
      return;
    }
    if (path !== null) client.track('page_view', { path });
  };
  let lastPath = nav.location.pathname;
  const emit = () => {
    const path = nav.location.pathname;
    if (path === lastPath) return; // dedup: no page_view when the pathname is unchanged
    lastPath = path;
    trackPath(path);
  };

  trackPath(lastPath);

  // pushState/replaceState update location synchronously, so emit() reads the NEW pathname.
  const originalPush = nav.history.pushState;
  const originalReplace = nav.history.replaceState;
  const wrappedPush = function (this: unknown, ...args: Parameters<typeof originalPush>) {
    originalPush.apply(this, args);
    emit();
  };
  // Brand the live wrapper so a re-wire detects it; the brand is gone once cleanup restores originalPush.
  (wrappedPush as { [NAV_PATCHED]?: true })[NAV_PATCHED] = true;
  nav.history.pushState = wrappedPush;
  nav.history.replaceState = function (this: unknown, ...args: Parameters<typeof originalReplace>) {
    originalReplace.apply(this, args);
    emit();
  };
  const onPopState = () => emit();
  nav.window.addEventListener('popstate', onPopState);

  return () => {
    nav.history.pushState = originalPush;
    nav.history.replaceState = originalReplace;
    nav.window.removeEventListener('popstate', onPopState);
  };
}
