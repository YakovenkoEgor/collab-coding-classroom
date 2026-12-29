const crypto = require("crypto");
const sandbox = require("../sandbox");

const ID = "java-output";
const MAX_REFERENCES = 20;
const MAX_BYTES = 64 * 1024;
class CheckConfigError extends Error {}

function validateReferences(cases) {
  if (!Array.isArray(cases) || cases.length > MAX_REFERENCES) {
    throw new CheckConfigError(`Допускается до ${MAX_REFERENCES} тестов`);
  }
  return cases.map((item, index) => {
    const number = index + 1;
    if (typeof item?.input !== "string" || typeof item?.expected !== "string") {
      throw new CheckConfigError(`Тест ${number}: нужны текстовые данные ввода и вывода`);
    }
    const pair = { input: item.input, expected: item.expected };
    for (const text of Object.values(pair)) {
      if (text.includes("\0") || Buffer.byteLength(text) > MAX_BYTES) {
        throw new CheckConfigError(`Тест ${number}: нужен текст до 64 КБ на поле`);
      }
    }
    const name = String(item.name || "").trim() || `Тест ${number}`;
    if (name.length > 150) throw new CheckConfigError("Название теста длиннее 150 символов");
    return { slot: `case_${number}`, filename: name, content: JSON.stringify(pair) };
  });
}

// Keep spaces, blank lines and token order significant. println and print
// should both work when the only difference is a final line break.
function normalize(text) {
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
}

const failures = {
  "Compilation Error": "Ошибка компиляции",
  "Compilation Time Limit Exceeded": "Превышено время компиляции",
  "Runtime Error": "Ошибка выполнения",
  "Time Limit Exceeded": "Превышено время выполнения",
};

async function run({ references, files, filename, assignment }) {
  const started = Date.now();
  const cases = references.map(ref => ({ name: ref.filename, ...JSON.parse(ref.content) }));
  const results = await sandbox.runJavaTests(files, filename, cases.map(c => c.input), {
    mirror: !!assignment.network_access,
  });
  const tests = cases.map(({ name, input, expected }, i) => {
    const result = results[i];
    if (!result) return { name, status: "Не запускался", passed: false };
    if (result.status === "Sandbox Error") {
      throw new Error("Песочница Java недоступна. Повторите проверку позже.");
    }
    const passed = result.status === "Accepted" && normalize(result.stdout) === normalize(expected);
    const status = passed ? "Пройден" : failures[result.status] || "Вывод не совпадает";
    return { name, status, passed, input, expected, actual: result.stdout,
      diagnostic: (result.compileOutput || result.stderr || "").slice(0, 4000) };
  });
  const passed = tests.filter(t => t.passed).length;
  const summary = `Пройдено тестов: ${passed} из ${tests.length}.`;
  return {
    verdict: passed === tests.length ? "accepted" : "rejected",
    score: passed / tests.length,
    report: { passed, tests },
    teacherReport: summary,
    studentReport: [summary, ...tests.map((t, i) => `- Тест ${i + 1}: ${t.status}`)].join("\n"),
    configHash: crypto.createHash("sha256").update(JSON.stringify(cases)).digest("hex"),
    toolVersion: "java-output-1",
    durationMs: Date.now() - started,
  };
}

module.exports = {
  ID, LABEL: "Сравнение вывода Java", APPLIES_TO: ["code"], MAX_REFERENCES,
  CheckConfigError, validateReferences, run,
  validateConfig: () => ({}),
  pickFile: (files, entry) => files.find(f => f.isEntry) || files.find(f => f.filename === entry),
};
