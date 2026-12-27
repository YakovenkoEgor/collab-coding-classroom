(async function initStatements() {
  const form = document.getElementById("statement");
  const message = document.getElementById("statement-message");
  const groupsBox = document.getElementById("statement-groups");
  const tasksBox = document.getElementById("statement-assignments");
  const totalsBox = document.getElementById("subtotals");
  const add = document.getElementById("add-subtotal");
  const download = document.getElementById("download-statement");

  let groups, assignments;
  try {
    await initTeacherPage();
    ({ groups, assignments } = await api("/api/grades/options"));
  } catch (err) {
    message.textContent = err.message;
    return;
  }
  if (!groups.length || !assignments.length) {
    message.textContent = !groups.length
      ? "Сначала добавьте учеников в разделе «Обучающиеся»."
      : "Для ведомости пока нет заданий с оценками.";
    return;
  }

  // Local indexes keep group names and arbitrary assignment titles out of attributes.
  function checklist(box, captions, checked) {
    box.innerHTML = `
      <label class="statement-all"><input type="checkbox"> Выбрать все</label>
      <div class="statement-options">${captions.map((caption, i) => `
        <label><input type="checkbox" value="${i}" ${checked ? "checked" : ""}>
          <span>${escapeHtml(caption)}</span></label>`).join("")}</div>`;
    const all = box.querySelector(".statement-all input");
    all.onchange = () => {
      for (const input of box.querySelectorAll(".statement-options input:enabled")) {
        input.checked = all.checked;
      }
    };
  }

  function selected(box) {
    const inputs = box.querySelectorAll(".statement-options input:enabled");
    const indexes = Array.from(inputs).filter(el => el.checked).map(el => Number(el.value));
    const all = box.querySelector(".statement-all input");
    all.disabled = !inputs.length;
    all.checked = inputs.length > 0 && indexes.length === inputs.length;
    all.indeterminate = indexes.length > 0 && !all.checked;
    return indexes;
  }

  const titles = assignments.map(a => a.title + (a.archived ? " (архив)" : ""));
  checklist(groupsBox, groups.map(g => `${g.name || "Без группы"} (${g.count})`), true);
  checklist(tasksBox, titles, true);
  const taskId = i => assignments[i].id;

  function update() {
    message.textContent = "";
    const groupIndexes = selected(groupsBox);
    const tasks = new Set(selected(tasksBox));
    for (const row of totalsBox.children) {
      for (const input of row.querySelectorAll(".statement-options input")) {
        input.disabled = !tasks.has(Number(input.value));
        input.parentElement.hidden = input.disabled;
      }
      selected(row);
    }
    const count = groupIndexes.reduce((sum, i) => sum + groups[i].count, 0);
    add.disabled = !tasks.size;
    download.disabled = !tasks.size || !count;
    document.getElementById("statement-count").textContent =
      `Учеников: ${count} · Заданий: ${tasks.size} · Итогов: ${totalsBox.childElementCount}`;
  }

  add.onclick = () => {
    const row = document.createElement("div");
    row.className = "statement-total";
    row.innerHTML = `<div class="button-row">
      <input type="text" required aria-label="Название итога" placeholder="Например, сумма за ЛР 1–3">
      <button type="button" class="secondary danger">Удалить итог</button>
    </div><div class="total-tasks"></div>`;
    checklist(row.querySelector(".total-tasks"), titles, false);
    row.querySelector("button").onclick = () => {
      row.remove();
      update();
    };
    totalsBox.appendChild(row);
    update();
    row.querySelector("input").focus();
  };
  form.onchange = update;
  form.onsubmit = async event => {
    event.preventDefault();
    const subtotals = [];
    for (const row of totalsBox.children) {
      const field = row.querySelector("input[type=text]");
      const name = field.value.trim();
      const assignmentIds = selected(row).map(taskId);
      if (!name || !assignmentIds.length) {
        const input = !name ? field : row.querySelector(".statement-options input:enabled");
        input.setCustomValidity(!name ? "Укажите название итога" : "Выберите задания для этого итога");
        input.reportValidity();
        input.setCustomValidity("");
        return;
      }
      subtotals.push({ name, assignmentIds });
    }
    const payload = {
      groups: selected(groupsBox).map(i => groups[i].name),
      assignmentIds: selected(tasksBox).map(taskId),
      subtotals,
    };
    form.inert = true;
    message.textContent = "Формируем ведомость…";
    try {
      const response = await fetch("/api/grades/export.csv", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error((await response.json()).error);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(await response.blob());
      link.download = `grades-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      message.textContent = "";
    } catch (err) {
      message.textContent = "Не удалось выгрузить ведомость. " + err.message;
    } finally {
      form.inert = false;
    }
  };
  update();
  form.hidden = false;
})();
