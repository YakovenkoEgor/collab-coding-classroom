const test = require("node:test");
const assert = require("node:assert/strict");
const sandbox = require("../sandbox");
const checker = require("../checks/javaOutput");

const files = [
  { filename: "Helper.java", content: "class Helper {}" },
  { filename: "App.java", isEntry: 1, content: "class App {}" },
  { filename: "input.txt", content: "original" },
];

function check(pairs) {
  return checker.run({
    files, filename: "App.java", assignment: { network_access: 0 },
    references: checker.validateReferences(pairs),
  });
}

test("test data must be text within the limits", () => {
  const valid = { input: "", expected: "" };
  for (const bad of [[{}], [{ ...valid, input: "\0" }],
    [{ ...valid, expected: "я".repeat(33000) }], Array(21).fill(valid)]) {
    assert.throws(() => checker.validateReferences(bad), checker.CheckConfigError);
  }
  assert.equal(checker.pickFile(files).filename, "App.java");
});

test("compare stdout, preserve spaces and extra lines, keep reference data private", async t => {
  t.mock.method(sandbox, "runJavaTests", async (project, entry, inputs, opts) => {
    assert.equal(project, files);
    assert.equal(entry, "App.java");
    assert.deepEqual(inputs, ["secret", "", "", ""]);
    assert.equal(opts.mirror, false);
    return ["ответ\r\n", "a ", "b\n\n", ""].map(stdout => ({
      status: "Accepted", stdout, stderr: "private diagnostic",
    }));
  });
  const result = await check([
    { name: "private", input: "secret", expected: "ответ" },
    { input: "", expected: "a" }, { input: "", expected: "b\n" }, { input: "", expected: "" },
  ]);
  assert.equal(result.verdict, "rejected");
  assert.equal(result.score, 0.5);
  assert.deepEqual(result.report.tests.map(t => t.passed), [true, false, false, true]);
  assert.doesNotMatch(result.studentReport, /private|secret|ответ/);
});

test("program failures, skipped cases and infrastructure failure are distinct", async t => {
  const mock = t.mock.method(sandbox, "runJavaTests", async () => [{ status: "Compilation Error" }]);
  const cases = Array(2).fill({ input: "", expected: "" });
  const result = await check(cases);
  assert.equal(result.verdict, "rejected");
  assert.match(result.studentReport, /Ошибка компиляции/);
  assert.match(result.studentReport, /Не запускался/);
  mock.mock.mockImplementation(async () => [{ status: "Sandbox Error" }]);
  await assert.rejects(check(cases), /Песочница/);
});
