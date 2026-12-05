// Lazy loaders for the media viewer and comments: the viewer waits for reader
// intent (with an idle fallback), the comments for their block approaching the
// viewport. Soft navigation disposes the previous instance.
import { glideTo } from "./anchor.js";

const mediaTriggers = ["pointerdown", "keydown", "focusin", "pointerover"];
let disposeMedia: (() => void) | null = null;
let mediaStarted = false;

function startMedia(): void {
  if (!document.querySelector(".post-body svg[data-mmd], .post-body img:not([data-inline])")) return;
  disposeMedia?.();
  disposeMedia = null;
  void import("./media.js").then((m) => {
    const dispose = m.initMediaViewer();
    disposeMedia = typeof dispose === "function" ? dispose : null;
  });
}

export function armMedia(): void {
  if (mediaStarted) {
    startMedia();
    return;
  }
  const start = (): void => {
    if (mediaStarted) return;
    mediaStarted = true;
    for (const type of mediaTriggers) document.removeEventListener(type, start, true);
    startMedia();
  };
  for (const type of mediaTriggers) document.addEventListener(type, start, true);
  const idle = (window as unknown as { requestIdleCallback?: (cb: () => void, o: { timeout: number }) => number })
    .requestIdleCallback;
  if (idle) idle(() => start(), { timeout: 1200 });
  else setTimeout(start, 300);
}

// The iframe is created on demand, never server-rendered, and only once its
// block is approaching the screen: a note read from the top never asks
// giscus.app for its comments. The observer and the instance are per page;
// armComments() (re)establishes them after every soft navigation and disposes
// the previous page's.
const COMMENTS_MARGIN = "100% 0px"; // one viewport above and below

let disposeComments: (() => void) | null = null;
/** The block the live instance (or its pending import) belongs to. */
let commentsBlock: HTMLElement | null = null;
/** Watches for the block to come near; null once it has loaded or been disarmed. */
let commentsWatch: IntersectionObserver | null = null;
let watchBlock: HTMLElement | null = null;

function stopWatching(): void {
  commentsWatch?.disconnect();
  commentsWatch = null;
  watchBlock = null;
}

function disposeInstance(): void {
  disposeComments?.();
  disposeComments = null;
  commentsBlock = null;
}

function startComments(block: HTMLElement): void {
  if (block === commentsBlock) return;
  stopWatching();
  disposeInstance();
  commentsBlock = block;
  void import("./comments.js").then((m) => {
    // A soft navigation may have swapped the page while the module loaded.
    if (commentsBlock !== block || !block.isConnected) return;
    disposeComments = m.initComments()?.dispose ?? null;
  });
}

export function armComments(): void {
  const block = document.querySelector<HTMLElement>("[data-giscus]");
  if (block && (block === commentsBlock || block === watchBlock)) return;
  stopWatching();
  disposeInstance();
  if (!block) return;
  // No IntersectionObserver: load eagerly. An ancient browser pays one
  // third-party fetch; comments still work, which beats never loading them.
  if (!("IntersectionObserver" in window)) {
    startComments(block);
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      // Entries queued before a re-arm are stale: only the live block may load.
      if (watchBlock !== block || !entries.some((e) => e.isIntersecting)) return;
      startComments(block);
    },
    { rootMargin: COMMENTS_MARGIN }
  );
  commentsWatch = io;
  watchBlock = block;
  io.observe(block);
}

// Jump-to-comments: scroll there and load it now — the click is intent enough,
// and the glide would arrive before the observer has had a chance to fire.
function setupCommentJumps(): void {
  const handler = (e: Event): void => {
    if (!(e.target as Element).closest?.("[data-scroll-comments]")) return;
    const target = document.getElementById("comments");
    if (!target) return;
    e.preventDefault();
    armComments();
    const block = document.querySelector<HTMLElement>("[data-giscus]");
    if (block) startComments(block);
    void glideTo(target, { gap: 16 });
    try {
      history.replaceState(history.state, "", "#comments");
    } catch {}
  };
  document.addEventListener("click", handler);
}
setupCommentJumps();
