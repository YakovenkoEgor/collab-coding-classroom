// Removes all student accounts and all assignments, with everything that
// hangs off them: submissions and their files, discussions and messages,
// grades, starter projects, and uploaded handouts (rows and files on disk).
//
// Teacher accounts are kept by default, so you can still sign in afterwards.
// Pass --all-users to remove them too: the login screen then offers to create
// the first teacher again.
//
//   npm run reset -- --yes
//   npm run reset -- --yes --all-users
//
// Takes a backup first unless --skip-backup is passed. Without --yes it only
// reports what it would delete.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

const args = process.argv.slice(2);
const confirmed = args.includes("--yes");
const skipBackup = args.includes("--skip-backup");
const allUsers = args.includes("--all-users");

if (confirmed && !skipBackup) {
  console.log("Taking a backup first...\n");
  require("./backup-db").backup();
  console.log("");
}

const db = require("../db/database");
const storage = require("../storage");

const counts = {
  students: db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'student'").get().c,
  assignments: db.prepare("SELECT COUNT(*) c FROM assignments").get().c,
  materials: db.prepare("SELECT COUNT(*) c FROM materials").get().c,
  material_files: db.prepare("SELECT COUNT(*) c FROM material_files").get().c,
  submissions: db.prepare("SELECT COUNT(*) c FROM submissions").get().c,
  submission_files: db.prepare("SELECT COUNT(*) c FROM submission_files").get().c,
  discussions: db.prepare("SELECT COUNT(*) c FROM discussions").get().c,
  messages: db.prepare("SELECT COUNT(*) c FROM messages").get().c,
  grades: db.prepare("SELECT COUNT(*) c FROM grades").get().c,
  assignment_files: db.prepare("SELECT COUNT(*) c FROM assignment_files").get().c,
  assignment_starter_files: db
    .prepare("SELECT COUNT(*) c FROM assignment_starter_files")
    .get().c,
  assignment_group_rules: db
    .prepare("SELECT COUNT(*) c FROM assignment_group_rules")
    .get().c,
  submission_uploads: db.prepare("SELECT COUNT(*) c FROM submission_uploads").get().c,
  notifications: db.prepare("SELECT COUNT(*) c FROM notifications").get().c,
  test_questions: db.prepare("SELECT COUNT(*) c FROM test_questions").get().c,
  test_attempts: db.prepare("SELECT COUNT(*) c FROM test_attempts").get().c,
  submission_renders: db
    .prepare("SELECT COUNT(*) c FROM submission_renders")
    .get().c,
  check_runs: db.prepare("SELECT COUNT(*) c FROM check_runs").get().c,
  assignment_reference_files: db
    .prepare("SELECT COUNT(*) c FROM assignment_reference_files")
    .get().c,
  events: db.prepare("SELECT COUNT(*) c FROM events").get().c,
  event_code_states: db.prepare("SELECT COUNT(*) c FROM event_code_states").get().c,
};

const teachers = db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'teacher'").get().c;
counts[allUsers ? "teachers_DELETED" : "teachers_kept"] = teachers;

console.log("About to delete:");
for (const [name, count] of Object.entries(counts)) {
  console.log(`  ${name.padEnd(26)} ${count}`);
}

if (!confirmed) {
  console.log("\nNothing was deleted. Re-run with --yes to go ahead.");
  process.exit(0);
}

// Handouts and student attachments live on disk; collect their names before
// the rows go away.
const storedNames = db
  .prepare(
    `SELECT stored_name FROM assignment_files
     UNION ALL
     SELECT stored_name FROM material_files
     UNION ALL
     SELECT stored_name FROM all_student_uploads`
  )
  .all();

// Children before parents - foreign keys are enforced.
const wipe = db.transaction(() => {
  db.prepare("DELETE FROM messages").run();
  db.prepare("DELETE FROM discussions").run();
  // Rendered diagrams hang off versions; children first, as everywhere here.
  db.prepare("DELETE FROM submission_renders").run();
  // Прогоны автопроверки ссылаются на версии работ, поэтому уходят раньше них.
  // Настройка проверки и эталоны - это материал задания, а не работа ученика:
  // они удаляются вместе с заданиями, ниже.
  db.prepare("DELETE FROM check_runs").run();
  db.prepare("DELETE FROM submission_files").run();
  db.prepare("DELETE FROM submissions").run();
  db.prepare("DELETE FROM grades").run();
  db.prepare("DELETE FROM assignment_files").run();
  db.prepare("DELETE FROM materials").run();
  db.prepare("DELETE FROM assignment_starter_files").run();
  db.prepare("DELETE FROM assignment_reference_files").run();
  db.prepare("DELETE FROM assignment_checks").run();
  db.prepare("DELETE FROM assignment_group_rules").run();
  db.prepare("DELETE FROM submission_uploads").run();
  // Test answers point at attempts and questions, both of which point at the
  // assignment - children first, as everywhere else here.
  db.prepare("DELETE FROM test_answers").run();
  db.prepare("DELETE FROM test_attempts").run();
  db.prepare("DELETE FROM test_options").run();
  db.prepare("DELETE FROM test_questions").run();
  // The process log points at both students and assignments, so it goes
  // before either. Export it first if it is worth keeping -
  // scripts/export-progsnap2.js.
  db.prepare("DELETE FROM events").run();
  db.prepare("DELETE FROM event_code_state_files").run();
  db.prepare("DELETE FROM event_code_states").run();
  db.prepare("DELETE FROM assignments").run();
  // notifications.created_by points at the teacher who wrote them, so these
  // have to go before any account does.
  db.prepare("DELETE FROM notifications").run();
  if (allUsers) {
    // grades.graded_by and assignment_files.uploaded_by point at teachers, so
    // those rows are already gone by this point.
    db.prepare("DELETE FROM users").run();
  } else {
    db.prepare("DELETE FROM users WHERE role = 'student'").run();
  }
});

wipe();

let removedFiles = 0;
for (const row of storedNames) {
  const full = storage.pathForStoredName(row.stored_name);
  if (full && fs.existsSync(full)) {
    fs.rmSync(full, { force: true });
    removedFiles++;
  }
}

console.log("\nDone.");
console.log(`  handout files removed from disk: ${removedFiles}`);
if (allUsers) {
  console.log("  no accounts left - the login screen will offer to create the first teacher");
}
console.log("Remaining:");
for (const table of [
  "users",
  "assignments",
  "materials",
  "material_files",
  "submissions",
  "submission_files",
  "discussions",
  "messages",
  "grades",
  "assignment_files",
  "assignment_starter_files",
  "assignment_group_rules",
  "submission_uploads",
  "notifications",
  "test_questions",
  "test_options",
  "test_attempts",
  "test_answers",
  "submission_renders",
  "events",
  "event_code_states",
  "event_code_state_files",
]) {
  console.log(
    `  ${table.padEnd(26)} ${db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c}`
  );
}
