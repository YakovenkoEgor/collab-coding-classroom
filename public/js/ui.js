// Behaviour shared by the student and teacher dashboards: a code editor whose
// height the user can drag, and the rule that opening something puts the
// reader back at the top of the page.

// ---------------------------------------------------------------------
// Wording shared by both dashboards
//
// Run statuses and version statuses are stored in the database in English -
// they are data, not text - so they are turned into Russian here, at the one
// place they reach the screen.
// ---------------------------------------------------------------------

const RUN_STATUS_LABEL = {
  Accepted: "выполнено",
  "Compilation Error": "ошибка компиляции",
  "Compilation Time Limit Exceeded": "компиляция не уложилась во время",
  "Time Limit Exceeded": "превышено время выполнения",
  "Runtime Error": "ошибка во время выполнения",
  "Sandbox Error": "ошибка песочницы",
  "Not run": "не запускалось",
  Saved: "сохранено",
  Error: "ошибка",
};

function runStatusLabel(status) {
  if (!status) return "—";
  return RUN_STATUS_LABEL[status] || status;
}

const VERSION_STATUS_LABEL = { draft: "черновик", submitted: "сдано" };

function versionStatusLabel(status) {
  if (!status) return "—";
  return VERSION_STATUS_LABEL[status] || status;
}

// ---------------------------------------------------------------------
// Resizable editor
//
// The .editor-layout element owns the height; the file tree and the Monaco
// container inside it fill whatever it is given (see style.css). Monaco is
// created with automaticLayout, so it follows the container by itself.
// The chosen height is remembered per browser, so it survives switching
// assignments and reloading the page.
// ---------------------------------------------------------------------

const EDITOR_HEIGHT_KEY = "classroom.editorHeight";
const DEFAULT_EDITOR_HEIGHT = 420;
const MIN_EDITOR_HEIGHT = 200;
const MAX_EDITOR_HEIGHT = 1400;

// ---------------------------------------------------------------------
// Automatic checking: wording and the report
//
// The checker writes its reports in markdown (see checker/README.md) - the
// same text works in a terminal, in a file and here. What reaches the screen
// is a handful of elements, so it is rendered by hand rather than by pulling
// in a markdown library: headings, lists, tables, bold and inline code, and
// nothing else gets through.
// ---------------------------------------------------------------------

const CHECK_VERDICT_LABEL = {
  accepted: "принято",
  rejected: "не принято",
  needs_review: "нужна проверка преподавателя",
  error: "проверка не выполнена",
};

function verdictLabel(verdict) {
  return CHECK_VERDICT_LABEL[verdict] || verdict || "";
}

function verdictBadge(verdict) {
  if (!verdict) return "";
  return `<span class="verdict ${verdict}">${escapeHtmlShared(
    verdictLabel(verdict)
  )}</span>`;
}

// escapeHtml lives in both dashboards; ui.js is loaded before them, so it
// carries its own copy under a name that cannot collide.
function escapeHtmlShared(str) {
  return String(str == null ? "" : str).replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]
  );
}

function inlineMarkdown(text) {
  return escapeHtmlShared(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/&lt;sub&gt;(.*?)&lt;\/sub&gt;/g, "<sub>$1</sub>");
}

function renderCheckMarkdown(markdown) {
  const lines = String(markdown || "").split("\n");
  const out = [];
  let list = null;
  let table = null;

  const closeList = () => {
    if (list) {
      out.push(`<ul>${list.join("")}</ul>`);
      list = null;
    }
  };
  const closeTable = () => {
    if (table) {
      const [head, ...body] = table;
      out.push(
        `<table><thead><tr>${head
          .map((cell) => `<th>${inlineMarkdown(cell)}</th>`)
          .join("")}</tr></thead><tbody>${body
          .map(
            (row) =>
              `<tr>${row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join("")}</tr>`
          )
          .join("")}</tbody></table>`
      );
      table = null;
    }
  };

  for (const raw of lines) {
    const line = raw.trim();

    if (line.startsWith("|")) {
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim());
      // The |---|---| separator row carries no data.
      if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
      closeList();
      if (!table) table = [];
      table.push(cells);
      continue;
    }
    closeTable();

    if (!line) {
      closeList();
      continue;
    }
    if (line.startsWith("- ")) {
      if (!list) list = [];
      list.push(`<li>${inlineMarkdown(line.slice(2))}</li>`);
      continue;
    }
    closeList();

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(3, heading[1].length + 1);
      out.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`);
      continue;
    }
    out.push(`<p>${inlineMarkdown(line)}</p>`);
  }
  closeList();
  closeTable();
  return out.join("");
}

function clampEditorHeight(px) {
  return Math.min(MAX_EDITOR_HEIGHT, Math.max(MIN_EDITOR_HEIGHT, Math.round(px)));
}

// Private browsing and blocked site data make localStorage throw, so a saved
// height is a convenience, never a requirement.
function storedEditorHeight() {
  try {
    const saved = parseInt(localStorage.getItem(EDITOR_HEIGHT_KEY), 10);
    return Number.isFinite(saved) ? clampEditorHeight(saved) : DEFAULT_EDITOR_HEIGHT;
  } catch {
    return DEFAULT_EDITOR_HEIGHT;
  }
}

function rememberEditorHeight(px) {
  try {
    localStorage.setItem(EDITOR_HEIGHT_KEY, String(px));
  } catch {
    // Nothing to do - the height still applies for this page.
  }
}

function applyEditorHeight(layout, px) {
  const height = clampEditorHeight(px);
  layout.style.setProperty("--editor-height", `${height}px`);
  return height;
}

// ---------------------------------------------------------------------
// Resizable file tree
//
// The same idea applied the other way round: a grip between the tree and the
// editor sets how the width is split between them.
// ---------------------------------------------------------------------

const TREE_WIDTH_KEY = "classroom.treeWidth";
const DEFAULT_TREE_WIDTH = 190;
const MIN_TREE_WIDTH = 110;
// The editor keeps at least this much, so dragging the tree wide can never
// squeeze the code out of sight.
const MIN_EDITOR_WIDTH = 220;

// Whichever pane sits next to the tree: the editor, or the note that replaces
// it when the open file is binary.
function visiblePane(layout) {
  return Array.from(layout.children).find(
    (el) => !el.classList.contains("file-tree") && !el.classList.contains("tree-resizer") && !el.hidden
  );
}

// The tree may grow by exactly as much as the pane next to it can give up.
// Measuring the pane rather than the whole layout keeps the grip itself and
// the gaps out of the arithmetic - they would otherwise be counted as room
// the editor has, and the editor would end up narrower than the minimum.
function clampTreeWidth(layout, px) {
  const wanted = Math.max(MIN_TREE_WIDTH, Math.round(px));
  const tree = layout.querySelector(".file-tree");
  const pane = visiblePane(layout);
  // Nothing is laid out yet (the card was just built): take the value as is;
  // the next call, during a drag, will clamp it.
  if (!tree || !pane || layout.clientWidth === 0) return wanted;

  const current = tree.getBoundingClientRect().width;
  const spare = pane.getBoundingClientRect().width - MIN_EDITOR_WIDTH;
  const max = Math.max(MIN_TREE_WIDTH, current + spare);
  return Math.min(max, wanted);
}

function storedTreeWidth() {
  try {
    const saved = parseInt(localStorage.getItem(TREE_WIDTH_KEY), 10);
    return Number.isFinite(saved) ? saved : DEFAULT_TREE_WIDTH;
  } catch {
    return DEFAULT_TREE_WIDTH;
  }
}

function rememberTreeWidth(px) {
  try {
    localStorage.setItem(TREE_WIDTH_KEY, String(px));
  } catch {
    // Nothing to do - the width still applies for this page.
  }
}

function applyTreeWidth(layout, px) {
  const width = clampTreeWidth(layout, px);
  layout.style.setProperty("--tree-width", `${width}px`);
  return width;
}

function addTreeResizer(layout) {
  const tree = layout.querySelector(".file-tree");
  if (!tree) return;
  applyTreeWidth(layout, storedTreeWidth());

  const grip = document.createElement("div");
  grip.className = "tree-resizer";
  grip.title = "Потяните, чтобы изменить ширину дерева проекта (двойной клик — вернуть обычную)";
  tree.after(grip);

  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    try {
      grip.setPointerCapture(event.pointerId);
    } catch {
      // See the height grip: capture is a convenience, not a requirement.
    }
    const startX = event.clientX;
    const startWidth = tree.getBoundingClientRect().width;

    const onMove = (move) => {
      rememberTreeWidth(applyTreeWidth(layout, startWidth + (move.clientX - startX)));
    };
    const onUp = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onUp);
    };

    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onUp);
  });

  grip.addEventListener("dblclick", () => {
    rememberTreeWidth(applyTreeWidth(layout, DEFAULT_TREE_WIDTH));
  });
}

// Gives an .editor-layout a grip underneath that drags its height, and one
// between the file tree and the editor that drags the width between them.
function makeEditorResizable(layout) {
  if (!layout || layout.dataset.resizable === "1") return;
  layout.dataset.resizable = "1";
  layout.classList.add("resizable");
  applyEditorHeight(layout, storedEditorHeight());
  addTreeResizer(layout);

  const grip = document.createElement("div");
  grip.className = "editor-resizer";
  grip.title = "Потяните, чтобы изменить высоту редактора (двойной клик — вернуть обычную)";
  layout.after(grip);

  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    // Capture keeps the drag alive when the pointer leaves the thin grip -
    // including when it passes over the editor, which swallows plain events.
    try {
      grip.setPointerCapture(event.pointerId);
    } catch {
      // Some pointer sources refuse capture; the drag still works, it just
      // ends if the pointer wanders off the grip.
    }
    const startY = event.clientY;
    const startHeight = layout.getBoundingClientRect().height;

    const onMove = (move) => {
      rememberEditorHeight(
        applyEditorHeight(layout, startHeight + (move.clientY - startY))
      );
    };
    const onUp = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onUp);
    };

    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onUp);
  });

  grip.addEventListener("dblclick", () => {
    rememberEditorHeight(applyEditorHeight(layout, DEFAULT_EDITOR_HEIGHT));
  });
}

// ---------------------------------------------------------------------
// Notifications
//
// Class-wide announcements the teacher writes, shown as full-width banners
// between the top bar and the working area. Closing one hides it for the rest
// of the session - the server remembers that per session, so it comes back on
// the next login while it is still active, and not before.
//
// The list is also handed to the page through onNotificationsLoaded, which
// the student's and the teacher's pages use to fill their own lists.
// ---------------------------------------------------------------------

let notifications = [];
// Ids the student asked to see again by clicking them in the sidebar. Only
// for this page view: an explicit click is not the same as the banner coming
// back on its own.
const revealedNotifications = new Set();
const NOTIFICATION_REFRESH_MS = 5 * 60 * 1000;

function formatNotificationDate(value) {
  const date = new Date(String(value).replace(" ", "T"));
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function renderNotificationBar() {
  const bar = document.getElementById("notification-bar");
  if (!bar) return;
  bar.innerHTML = "";

  for (const item of notifications) {
    if (item.dismissed && !revealedNotifications.has(item.id)) continue;

    const banner = document.createElement("div");
    banner.className = "notification-banner";
    banner.dataset.id = item.id;

    const body = document.createElement("div");
    body.className = "notification-body";
    // textContent, not innerHTML: the text is whatever the teacher typed.
    body.textContent = item.body;
    banner.appendChild(body);

    const until = document.createElement("span");
    until.className = "notification-until";
    until.textContent = `до ${formatNotificationDate(item.activeUntil)}`;
    banner.appendChild(until);

    const close = document.createElement("button");
    close.className = "notification-close";
    close.textContent = "×";
    close.title = "Закрыть до конца сессии";
    close.onclick = () => dismissNotification(item.id);
    banner.appendChild(close);

    bar.appendChild(banner);
  }
}

async function loadNotifications() {
  if (!document.getElementById("notification-bar")) return;
  try {
    const res = await fetch("/api/notifications", {
      headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) return; // not logged in yet, or the server is unhappy - the
    // page's own loader deals with that
    const data = await res.json();
    notifications = Array.isArray(data.notifications) ? data.notifications : [];
  } catch {
    return; // offline: leave whatever is on screen alone
  }
  renderNotificationBar();
  if (typeof window.onNotificationsLoaded === "function") {
    window.onNotificationsLoaded(notifications);
  }
}

async function dismissNotification(id) {
  revealedNotifications.delete(id);
  const item = notifications.find((n) => n.id === id);
  if (item) item.dismissed = true;
  renderNotificationBar();
  if (typeof window.onNotificationsLoaded === "function") {
    window.onNotificationsLoaded(notifications);
  }
  try {
    await fetch(`/api/notifications/${id}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
  } catch {
    // The banner is already gone from this page; the worst case is that it
    // comes back on the next reload.
  }
}

// Brings a closed banner back, for the student who wants to re-read it.
function revealNotification(id) {
  revealedNotifications.add(id);
  renderNotificationBar();
  scrollToTop();
}

loadNotifications();
// An announcement posted while the page is open should still turn up, and an
// expired one should go away, without the student reloading.
setInterval(loadNotifications, NOTIFICATION_REFRESH_MS);

// ---------------------------------------------------------------------
// Collapsible sidebar
//
// The arrow next to the first heading folds the whole panel away, leaving a
// strip just wide enough to hold the arrow itself - so a long assignment or
// class list can be put aside while reading code. The choice is remembered
// per browser.
// ---------------------------------------------------------------------

const SIDEBAR_KEY = "classroom.sidebarCollapsed";

function setSidebarCollapsed(collapsed) {
  const layout = document.querySelector(".layout");
  const toggle = document.getElementById("sidebar-toggle");
  if (!layout || !toggle) return;

  layout.classList.toggle("sidebar-collapsed", collapsed);
  // ‹ folds it away, › brings it back - the arrow points where it goes.
  toggle.textContent = collapsed ? "›" : "‹";
  toggle.title = collapsed ? "Показать панель" : "Свернуть панель";
  toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  try {
    localStorage.setItem(SIDEBAR_KEY, collapsed ? "1" : "0");
  } catch {
    // Remembering it is a nicety; the toggle itself still works.
  }
}

function setupSidebarToggle() {
  const toggle = document.getElementById("sidebar-toggle");
  if (!toggle) return;
  let collapsed = false;
  try {
    collapsed = localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    collapsed = false;
  }
  setSidebarCollapsed(collapsed);
  toggle.onclick = () => {
    const layout = document.querySelector(".layout");
    setSidebarCollapsed(!(layout && layout.classList.contains("sidebar-collapsed")));
  };
}

setupSidebarToggle();

// ---------------------------------------------------------------------
// Back to the top when something is opened
//
// Both dashboards replace the whole main panel on a click. Without this, a
// teacher who scrolled to the end of a long class list and clicked a student
// would land halfway down the new page and have to scroll back up.
// ---------------------------------------------------------------------

function scrollToTop() {
  window.scrollTo({ top: 0, behavior: "auto" });
  // The panels are scroll containers of their own on short viewports.
  document.querySelectorAll(".main, .sidebar").forEach((box) => {
    box.scrollTop = 0;
  });
}

// Clicks that open something new, as opposed to clicks that work inside what
// is already open (typing in the editor, picking a file, deleting a message).
const NAVIGATION_SELECTOR = [
  ".assignment-item", // an assignment or a student in the sidebar
  "tr.student-row", // a row in a roster or profile table
  ".version-item", // a saved version
  ".linked-version", // "→ referring to v2" in the discussion
  "#back-to-overview",
  "#new-assignment-btn",
  "#edit-assignment-btn",
].join(", ");

// Capture phase: the handlers that repaint the panel run afterwards, so the
// scroll happens before the new content lands rather than fighting it.
document.addEventListener(
  "click",
  (event) => {
    const target = event.target;
    if (target instanceof Element && target.closest(NAVIGATION_SELECTOR)) {
      scrollToTop();
    }
  },
  true
);

// Shared by the student's working copy and the teacher's read-only review.
function uploadHistoryHtml(history, review = false) {
  return history.map((version, index) => {
    const when = new Date(version.submittedAt.replace(" ", "T") + "Z").toLocaleString("ru-RU");
    return `<details ${review && !index ? "open" : ""}>
      <summary>Версия ${version.version} · ${when}</summary>
      ${version.files.map(f => `<div class="file-item">
        <a href="/api/uploads/${f.id}/download">${escapeHtml(f.originalName)}</a>
        <span class="muted">${formatSize(f.size)}</span>
      </div>`).join("")}
    </details>`;
  }).join("");
}
