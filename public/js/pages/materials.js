// Both roles share the reading view. Only the teacher page loads the form helpers.
(async function materialsPage() {
  const teacher = !location.pathname.startsWith("/student/");
  const main = document.getElementById("main-content");
  const endpoint = "/api/materials";

  function fileLink(id, file) {
    return `<a href="/api/materials/${id}/files/${file.id}/download" download>
      ↓ ${escapeHtml(file.name)} <small class="muted">${formatSize(file.size)}</small></a>`;
  }

  function card(item) {
    const groups = item.groups.length ? item.groups.join(", ") : "Все группы";
    return `<article class="card material-card">
      <div>
        <h2>${escapeHtml(item.topic)}</h2>
        <div class="material-audience">${escapeHtml(groups)}</div>
        ${item.description ? `<div class="material-description">${escapeHtml(item.description)}</div>` : ""}
        ${teacher ? `<div class="button-row">
          <a class="button-link secondary" href="/materials?id=${item.id}">Изменить</a>
          <button class="secondary danger" data-delete="${item.id}">Удалить</button>
        </div>` : ""}
      </div>
      ${item.files.length ? `<div class="material-downloads"><h3>Файлы</h3>
        ${item.files.map(f => fileLink(item.id, f)).join("")}</div>` : ""}
    </article>`;
  }

  function list(items) {
    if (teacher) {
      document.querySelector(".page-head").insertAdjacentHTML("beforeend",
        '<a class="button-link" href="/materials/new">+ Новый материал</a>');
    }
    main.innerHTML = `<h1 class="page-title">Материалы</h1>` +
      (items.length ? items.map(card).join("") : '<p class="card muted">Материалов пока нет.</p>');
    for (const button of main.querySelectorAll("[data-delete]")) {
      button.onclick = async () => {
        const item = items.find(m => m.id === Number(button.dataset.delete));
        if (!confirm(`Удалить материал «${item.topic}» вместе с файлами?`)) return;
        button.disabled = true;
        try {
          await api(`${endpoint}/${item.id}`, { method: "DELETE" });
          location.reload();
        } catch (err) {
          button.disabled = false;
          alert(err.message);
        }
      };
    }
  }

  async function edit(item) {
    setBackLink("/materials", "← Все материалы");
    const { groups, allowed } = await api(endpoint + "/options");
    const choices = [...new Set([...groups, ...item.groups])];
    const pending = [];
    const removed = new Set();
    main.innerHTML = `
      <h1 class="page-title">${item.id ? "Редактирование материала" : "Новый материал"}</h1>
      <form class="card" id="material-form">
        <div class="form-row"><label for="topic">Тема</label>
          <input id="topic" required autofocus></div>
        <div class="form-row"><label for="description">Описание (необязательно)</label>
          <textarea id="description" rows="5"></textarea></div>
        <h3>Группы</h3>
        <p class="muted">Материал видят все ученики. Отметьте группы, которым он нужен, или оставьте список пустым для всех.</p>
        <div class="material-groups">${choices.map((name, i) =>
          `<label><input type="checkbox" name="group" value="${i}" ${item.groups.includes(name) ? "checked" : ""}>
            ${escapeHtml(name)}</label>`).join("") || "Учебных групп пока нет."}</div>
        <h3>Прикреплённые файлы</h3>
        <p class="muted">PPTX, DOCX, XLSX, PDF, TXT, MD и другие форматы. До ${MAX_UPLOAD_FILES} файлов по ${MAX_UPLOAD_MB} МБ.</p>
        <input type="file" id="picker" multiple aria-label="Добавить файлы">
        <div id="attached"></div>
        <div role="alert" id="material-error"></div>
        <div class="button-row">
          <button type="submit">${item.id ? "Сохранить изменения" : "Создать материал"}</button>
          <a class="button-link secondary" href="/materials">Отмена</a>
        </div>
      </form>`;

    const form = document.getElementById("material-form");
    const picker = form.querySelector("#picker");
    const topic = form.querySelector("#topic");
    const description = form.querySelector("#description");
    topic.value = item.topic;
    description.value = item.description;
    picker.accept = allowed.join(",");
    function error(message) {
      const area = form.querySelector("#material-error");
      area.className = message ? "form-message error" : "";
      area.textContent = message;
    }

    function renderFiles() {
      const container = form.querySelector("#attached");
      container.replaceChildren();
      for (const file of [...item.files, ...pending]) {
        const row = document.createElement("div");
        row.className = "material-file";
        const deleted = removed.has(file.id);
        row.innerHTML = `<span>${file.id ? fileLink(item.id, file) : escapeHtml(file.name)}</span>
          <button type="button" class="secondary">${deleted ? "Вернуть" : "Убрать"}</button>`;
        row.classList.toggle("removed", deleted);
        row.querySelector("button").onclick = () => {
          if (!file.id) pending.splice(pending.indexOf(file), 1);
          else if (deleted) removed.delete(file.id);
          else removed.add(file.id);
          error("");
          renderFiles();
        };
        container.appendChild(row);
      }
    }
    renderFiles();
    picker.onchange = () => {
      const files = Array.from(picker.files);
      picker.value = "";
      for (const file of files) {
        if (!allowed.some(ext => file.name.toLowerCase().endsWith(ext))) {
          return error(`Формат файла «${file.name}» не поддерживается`);
        }
        if (!file.size) return error(`Файл «${file.name}» пуст`);
        if (file.size > MAX_UPLOAD_MB * 1024 ** 2) return error(`«${file.name}» больше ${MAX_UPLOAD_MB} МБ`);
      }
      pending.push(...files);
      error("");
      renderFiles();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!topic.value.trim()) return error("Укажите тему");
      if (item.files.length - removed.size + pending.length > MAX_UPLOAD_FILES) {
        return error(`Можно прикрепить не более ${MAX_UPLOAD_FILES} файлов`);
      }
      if (pending.reduce((sum, f) => sum + f.size, 0) > 44 * 1024 ** 2) {
        return error("За одно сохранение можно загрузить до 44 МБ. Добавьте остальные файлы при редактировании.");
      }
      const selected = [...form.querySelectorAll("[name=group]:checked")].map(el => choices[el.value]);
      form.inert = true;
      try {
        const files = await readFilesAsBase64(pending);
        await api(item.id ? endpoint + "/" + item.id : endpoint, {
          method: item.id ? "PUT" : "POST",
          body: JSON.stringify({ topic: topic.value, description: description.value,
            groups: selected, files, removeIds: [...removed] }),
        });
        location.href = "/materials";
      } catch (err) {
        form.inert = false;
        error(err.message);
      }
    };
  }

  try {
    if (teacher) await initTeacherPage();
    else await initStudentPage();
    if (teacher && location.pathname.replace(/\/$/, "") === "/materials/new") {
      return await edit({ topic: "", description: "", groups: [], files: [] });
    }
    const { materials } = await api(endpoint);
    const id = new URLSearchParams(location.search).get("id");
    if (teacher && id !== null) {
      const item = materials.find(m => m.id === Number(id));
      if (!item) throw new Error("Материал не найден");
      await edit(item);
    } else list(materials);
  } catch (err) {
    main.innerHTML = `<p class="form-message error">${escapeHtml(err.message)}</p>`;
  }
})();
