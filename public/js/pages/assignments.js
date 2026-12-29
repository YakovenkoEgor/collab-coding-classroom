// /assignments is the table. ?id=N opens the overview, &edit=1 the form.
function renderAssignmentTable() {
  const columns = [
    ["title", "Название задания"],
    ["type", "Тип"],
    ["created", "Создано"],
    ["pending", "Работ на проверку"],
  ];
  const main = mainContent();
  const counts = [...new Set(assignments.map(a => pendingReview.byAssignment[a.id] || 0))]
    .sort((a, b) => a - b);
  main.innerHTML = `
    <h2 class="page-title">Задания</h2>
    <div class="card assignment-table">
      <table class="roster">
        <thead>
          <tr>
            ${columns.map(([key, label]) => `<th class="sortable" tabindex="0" data-sort="${key}">
              ${label} <span class="sort-arrow" aria-hidden="true"></span></th>`).join("")}
            <th class="roster-actions">Действия</th>
          </tr>
          <tr class="filter-row">
            <th><input class="filter" data-filter="title" type="search" aria-label="Название задания" placeholder="фильтр"></th>
            <th><select class="filter" data-filter="type" aria-label="Тип задания">
              <option value="">все типы</option>
              ${ASSIGNMENT_TYPES.map(t => `<option value="${t.value}">${t.label}</option>`).join("")}
            </select></th>
            <th><input class="filter" data-filter="created" type="search" aria-label="Дата создания" placeholder="дд.мм.гггг"></th>
            <th><select class="filter" data-filter="pending" aria-label="Работ на проверку">
              <option value="">все</option>
              <option value="some">есть на проверку</option>
              ${counts.map(n => `<option value="${n}">${n}</option>`).join("")}
            </select></th>
            <th></th>
          </tr>
        </thead>
        <tbody></tbody>
      </table>
      <p class="muted" style="font-size:12px" aria-live="polite"></p>
    </div>`;

  let sortBy = "created";
  let direction = -1;
  const headers = main.querySelectorAll("th.sortable");
  const filters = main.querySelectorAll(".filter");
  const body = main.querySelector("tbody");
  const collator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
  const rows = assignments.map(a => {
    const created = new Date(a.created_at.replace(" ", "T") + "Z");
    return { ...a, created, date: created.toLocaleDateString("ru-RU"),
      pending: pendingReview.byAssignment[a.id] || 0 };
  });

  function redraw() {
    const filter = Object.fromEntries(Array.from(filters, el => [el.dataset.filter, el.value.trim()]));
    const shown = rows.filter(a =>
      a.title.toLowerCase().includes(filter.title.toLowerCase()) &&
      (!filter.type || a.type === filter.type) &&
      a.date.includes(filter.created) &&
      (!filter.pending || (filter.pending === "some" ? a.pending > 0 : a.pending === Number(filter.pending)))
    );
    shown.sort((a, b) => {
      const diff = sortBy === "title" ? collator.compare(a.title, b.title)
        : sortBy === "type" ? collator.compare(TYPE_LABEL[a.type], TYPE_LABEL[b.type])
        : a[sortBy] - b[sortBy];
      return diff * direction || b.id - a.id;
    });
    for (const header of headers) {
      const active = sortBy === header.dataset.sort;
      const arrow = header.querySelector(".sort-arrow");
      arrow.classList.toggle("active", active);
      arrow.textContent = !active ? "↕" : direction === 1 ? "↑" : "↓";
      header.setAttribute("aria-sort", !active ? "none" : direction === 1 ? "ascending" : "descending");
    }
    body.innerHTML = shown.map(a => `
      <tr class="roster-row" data-id="${a.id}">
        <td>${escapeHtml(a.title)}</td>
        <td>${typeBadge(a.type)}</td>
        <td>${a.date}</td>
        <td class="${a.pending ? "has-pending" : "muted"}">${a.pending}</td>
        <td class="roster-actions">
          <button class="secondary small" data-edit="${a.id}" title="Изменить задание">Изменить</button>
          <button class="delete-file" data-delete="${a.id}" title="Удалить задание" aria-label="Удалить задание">×</button>
        </td>
      </tr>`).join("") || `<tr><td class="muted" colspan="5">${rows.length
        ? "По этим фильтрам заданий нет." : "Заданий пока нет. Нажмите «Новое задание»."}</td></tr>`;
    main.querySelector("p").textContent = `Показано: ${shown.length} из ${rows.length}.`;
  }

  for (const header of headers) {
    header.onclick = () => {
      direction = sortBy === header.dataset.sort ? -direction : 1;
      sortBy = header.dataset.sort;
      redraw();
    };
    header.onkeydown = event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        header.click();
      }
    };
  }
  for (const input of filters) input.oninput = redraw;
  body.onclick = async event => {
    const row = event.target.closest("tr[data-id]");
    if (!row) return;
    const id = Number(row.dataset.id);
    const remove = event.target.closest("[data-delete]");
    if (remove) {
      remove.disabled = true;
      const assignment = rows.find(a => a.id === id);
      if (await requestAssignmentDeletion(assignment)) {
        rows.splice(rows.indexOf(assignment), 1);
        redraw();
      } else remove.disabled = false;
      return;
    }
    const edit = event.target.closest("[data-edit]") ? "&edit=1" : "";
    location.href = `/assignments?id=${id}${edit}`;
  };
  redraw();
}

(async function initAssignments() {
  await initTeacherPage();
  await loadAssignments();
  const params = new URLSearchParams(location.search);
  const id = parseInt(params.get("id"), 10);
  if (Number.isNaN(id)) {
    renderAssignmentTable();
    return;
  }
  setBackLink("/assignments", "← Ко всем заданиям");
  const assignment = assignments.find(a => a.id === id);
  if (!assignment) {
    mainContent().innerHTML = '<div class="card muted">Задание не найдено.</div>';
    return;
  }
  if (params.get("edit") === "1") {
    activeAssignment = assignment;
    await editActiveAssignment();
  } else await selectAssignment(assignment);
})();
