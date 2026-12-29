import { initReadingResize } from "./sidebar.js";
import { onNavigate } from "./spa.js";
import { readStore, writeStore } from "./store.js";
import { fill, uiStrings } from "./strings.js";

type Visit = [id: string, at: number];
const LIMIT = 30;

function visits(raw: string | null): Visit[] {
  try {
    const parsed = JSON.parse(raw || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v) => Array.isArray(v) && typeof v[0] === "string" &&
      Number.isSafeInteger(v[1]) && v[1] > 0 && v[1] <= 8.64e15).slice(0, LIMIT);
  } catch {
    return [];
  }
}

export function initReadingHistory(): void {
  const panel = document.querySelector<HTMLElement>("#sidebar .reading-history");
  if (!panel) return;
  const handle = panel.querySelector<HTMLElement>(".rh-resizer")!;
  const toggle = panel.querySelector<HTMLButtonElement>(".rh-toggle")!;
  const count = panel.querySelector<HTMLElement>(".rh-count")!;
  const clear = panel.querySelector<HTMLButtonElement>(".rh-clear")!;
  const body = panel.querySelector<HTMLElement>("#reading-list")!;
  const list = body.querySelector("ol")!;
  const key = `noteflow:reading:${panel.dataset.base}`;
  const folded = `${key}:folded`;
  const t = uiStrings();
  const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const date = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });

  // The current tree, never stored data, supplies every title and destination.
  const notes = new Map<string, HTMLAnchorElement>();
  const idOf = (link: HTMLAnchorElement) => link.classList.contains("is-private") ? link.dataset.historyId : link.getAttribute("href");
  for (const link of document.querySelectorAll<HTMLAnchorElement>("#sidebar .tree-link")) {
    const id = idOf(link);
    if (id) notes.set(id, link);
  }
  let entries = visits(readStore(localStorage, key));

  const save = (next: Visit[]): void => {
    entries = next;
    writeStore(localStorage, key, JSON.stringify(entries));
  };

  const syncControls = (): void => {
    toggle.setAttribute("aria-expanded", String(!body.hidden));
    count.textContent = String(list.childElementCount);
    clear.hidden = body.hidden || !list.childElementCount;
  };

  const setTime = (time: HTMLTimeElement, at: number): void => {
    const when = new Date(at);
    time.dateTime = when.toISOString();
    time.textContent = (when.toDateString() === new Date().toDateString() ? clock : date).format(when);
  };

  const render = (): void => {
    const rows = document.createDocumentFragment();
    for (const [id, at] of entries) {
      const note = notes.get(id);
      if (!note) continue;
      const row = document.createElement("li");
      const link = document.createElement("a");
      link.href = note.href;
      if (note.hasAttribute("aria-current")) link.setAttribute("aria-current", "page");
      const name = document.createElement("span");
      name.textContent = link.title = note.textContent || "";
      const lock = note.querySelector(".tree-lock");
      if (lock) name.prepend(lock.cloneNode(true));
      const time = document.createElement("time");
      setTime(time, at);
      link.append(name, time);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.title = fill(t.removeHistory, { q: link.title });
      remove.setAttribute("aria-label", remove.title);
      remove.addEventListener("click", () => {
        const next = row.nextElementSibling ?? row.previousElementSibling;
        save(entries.filter(([other]) => other !== id));
        row.remove();
        syncControls();
        (next?.querySelector("button") ?? toggle).focus();
      });
      row.append(link, remove);
      rows.append(row);
    }
    list.replaceChildren(rows);
    syncControls();
  };

  const showLatest = (): void => {
    render();
    body.scrollTop = 0;
  };

  const expand = (open: boolean): void => {
    body.hidden = !open;
    writeStore(localStorage, folded, String(!open));
    if (open) showLatest();
    else syncControls();
  };

  const record = (source?: HTMLAnchorElement): void => {
    // Navigation hooks run after the tree highlight changes but before pushState.
    const current = document.querySelector<HTMLAnchorElement>('#sidebar .tree-link[aria-current="page"]');
    const id = current && idOf(current);
    if (!id) return render();
    const latest: Visit = [id, Date.now()];
    save([latest, ...entries.filter(([other]) => other !== id)].slice(0, LIMIT));

    // Keep the visible rows in place while picking from them. Only storage needs
    // the new order until the list reopens or a visit starts elsewhere.
    if (!source || !list.contains(source) || source.href !== current.href) return showLatest();
    list.querySelector("a[aria-current]")?.removeAttribute("aria-current");
    source.setAttribute("aria-current", "page");
    setTime(source.querySelector("time")!, latest[1]);
  };

  toggle.addEventListener("click", () => expand(!!body.hidden));
  clear.addEventListener("click", () => {
    if (!window.confirm(t.confirmClearReadingHistory)) return;
    save([]);
    render();
    toggle.focus();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== key && event.key !== null) return;
    entries = visits(event.newValue);
    render();
  });
  body.hidden = readStore(localStorage, folded) === "true";
  record();
  initReadingResize(handle, body, `${key}:height`, expand);
  panel.hidden = false;
  onNavigate((_, source) => record(source));
}
