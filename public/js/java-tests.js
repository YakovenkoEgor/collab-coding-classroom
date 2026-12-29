// Private test data stays separate from starter files and handouts.
function setupJavaTests(existing) {
  const panel = document.getElementById("java-tests");
  panel.innerHTML = `
    ${assignmentHeading("Автоматическая проверка", "Сравнивается весь стандартный вывод, включая пробелы. Формат переноса строк и один завершающий перенос не учитываются. Ученики видят результаты без тестовых данных. Оценку выставляете вы.")}
    <label class="checkbox-label">
      <input type="checkbox" id="java-enabled"> Сравнивать вывод программы с эталонным
    </label>
    <div id="java-test-body" hidden>
      ${assignmentHeading("Тестовые данные", "До 20 тестов. Введите текст или загрузите файлы UTF-8 до 64 КБ на поле. Для пакетной загрузки выберите пары с одинаковыми именами, например 01.in и 01.out.")}
      <div id="java-cases"></div>
      <div class="button-row">
        <button type="button" class="secondary" id="java-add">+ Добавить тест</button>
        <button type="button" class="secondary" id="java-batch">Загрузить пары .in / .out</button>
        <input type="file" id="java-picker" hidden multiple accept=".in,.out">
      </div>
    </div>`;
  const enabled = panel.querySelector("#java-enabled");
  const list = panel.querySelector("#java-cases");
  const picker = panel.querySelector("#java-picker");
  const addButton = panel.querySelector("#java-add");
  const batch = panel.querySelector("#java-batch");
  const save = document.getElementById("create-assignment-btn");

  function update() {
    panel.querySelector("#java-test-body").hidden = !enabled.checked;
    addButton.disabled = batch.disabled = list.childElementCount >= 20;
    Array.from(list.children).forEach((row, i) => {
      row.querySelector("strong").textContent = `Тест ${i + 1}`;
    });
  }

  async function read(file) {
    if (file.size > 65536) throw new Error(`«${file.name}» больше 64 КБ`);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      throw new Error(`Не удалось прочитать «${file.name}» как UTF-8`);
    }
  }

  function add(test = {}) {
    const row = document.createElement("section");
    row.className = "check-ref";
    row.innerHTML = `<div class="check-ref-head">
      <strong></strong>
      <input class="check-ref-name" maxlength="150" placeholder="Название (необязательно)">
      <button type="button" class="secondary danger">Удалить</button>
    </div>
    <div class="check-grid">
      <label class="inline-label">Ввод (stdin)
        <textarea rows="4" class="case-input" spellcheck="false"></textarea>
        <input type="file">
      </label>
      <label class="inline-label">Эталонный вывод (stdout)
        <textarea rows="4" class="case-expected" spellcheck="false"></textarea>
        <input type="file">
      </label>
    </div>`;
    row.querySelector(".check-ref-name").value = test.name || "";
    row.querySelector(".case-input").value = test.input || "";
    row.querySelector(".case-expected").value = test.expected || "";
    row.querySelector("button").onclick = () => { row.remove(); update(); };
    for (const input of row.querySelectorAll("input[type=file]")) {
      input.onchange = () => importFiles(input, async ([file]) => {
        input.previousElementSibling.value = await read(file);
      });
    }
    list.appendChild(row);
    update();
  }

  async function importFiles(input, load) {
    if (!input.files.length) return;
    panel.inert = true;
    save.disabled = true;
    try {
      await load(Array.from(input.files));
    } catch (err) {
      alert(err.message);
    } finally {
      input.value = "";
      save.disabled = false;
      panel.inert = false;
    }
  }

  enabled.onchange = update;
  addButton.onclick = () => add();
  batch.onclick = () => picker.click();
  picker.onchange = () => importFiles(picker, async files => {
    const pairs = new Map();
    for (const file of files) {
      const match = /^(.+)\.(in|out)$/i.exec(file.name);
      if (!match) throw new Error(`Нужны файлы .in и .out: ${file.name}`);
      const name = match[1];
      const key = match[2].toLowerCase() === "in" ? "input" : "expected";
      const pair = pairs.get(name) || { name };
      if (key in pair) throw new Error(`Файл указан дважды: ${file.name}`);
      pair[key] = file;
      pairs.set(name, pair);
    }
    if (pairs.size + list.childElementCount > 20) throw new Error("Можно добавить до 20 тестов");
    const tests = [];
    for (const [name, pair] of pairs) {
      if (!pair.input || !pair.expected) throw new Error(`Для «${name}» нужны оба файла .in и .out`);
      tests.push({ name, input: await read(pair.input), expected: await read(pair.expected) });
    }
    tests.sort((a, b) => a.name.localeCompare(b.name, "ru", { numeric: true })).forEach(add);
  });

  if (existing?.settings?.checker === "java-output") {
    enabled.checked = existing.settings.enabled;
    for (const ref of existing.references) add({ name: ref.filename, ...JSON.parse(ref.content) });
  }
  update();

  return () => {
    const references = Array.from(list.children, row => ({
      name: row.querySelector(".check-ref-name").value,
      input: row.querySelector(".case-input").value,
      expected: row.querySelector(".case-expected").value,
    }));
    if (!enabled.checked && !references.length) return null;
    if (!references.length) throw new Error("Добавьте хотя бы один тест для проверки вывода");
    return { checker: "java-output", enabled: enabled.checked, references };
  };
}
