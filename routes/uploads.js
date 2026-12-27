// Student attachments on free-form assignments.
//
// The working set is editable. Each explicit hand-in snapshots its file references.

const express = require("express");
const db = require("../db/database");
const { requireLogin, requireRole } = require("../middleware/auth");
const storage = require("../storage");
const rules = require("../assignmentRules");
const progsnap = require("../progsnap");

const router = express.Router();

// A student always works on their own files; a teacher passes ?studentId=.
function resolveStudentId(req) {
  if (req.session.user.role === "student") return req.session.user.id;
  const studentId = parseInt(req.query.studentId, 10);
  return Number.isNaN(studentId) ? null : studentId;
}

function uploadsFor(assignmentId, studentId) {
  return db
    .prepare(
      `SELECT id, original_name AS originalName, size_bytes AS size,
              created_at AS createdAt
       FROM submission_uploads
       WHERE assignment_id = ? AND student_id = ?
       ORDER BY id`
    )
    .all(assignmentId, studentId);
}

function historyFor(assignmentId, studentId) {
  const rows = db.prepare(`SELECT s.id, s.version_number, s.created_at,
      f.upload_id, f.original_name, f.size_bytes
    FROM submissions s JOIN submitted_uploads f ON f.submission_id = s.id
    WHERE s.assignment_id = ? AND s.student_id = ?
    ORDER BY s.version_number DESC, f.upload_id`).all(assignmentId, studentId);
  const versions = new Map();
  for (const row of rows) {
    if (!versions.has(row.id)) versions.set(row.id, {
      version: row.version_number, submittedAt: row.created_at, files: [],
    });
    versions.get(row.id).files.push({
      id: row.upload_id, originalName: row.original_name, size: row.size_bytes,
    });
  }
  return [...versions.values()];
}

function discardIfUnsubmitted(name) {
  if (!db.prepare("SELECT 1 FROM submitted_uploads WHERE stored_name = ?").get(name)) {
    storage.removeFile(name);
  }
}

function requireFreeform(assignmentId) {
  const assignment = db
    .prepare("SELECT * FROM assignments WHERE id = ?")
    .get(assignmentId);
  if (!assignment) return { error: "Задание не найдено", status: 404 };
  if (assignment.type !== "freeform") {
    return { error: "В этом задании файлы не принимаются", status: 400 };
  }
  return { assignment };
}

// The limits, so the browser can warn before uploading anything.
router.get("/limits", requireLogin, (req, res) => {
  res.json({
    maxFiles: storage.MAX_STUDENT_FILES,
    maxBytes: storage.MAX_STUDENT_FILE_BYTES,
    blockedExtensions: storage.BLOCKED_STUDENT_EXTENSIONS,
  });
});

router.get("/assignment/:assignmentId", requireLogin, (req, res) => {
  const studentId = resolveStudentId(req);
  if (!studentId) return res.status(400).json({ error: "Не указан ученик" });
  const history = historyFor(req.params.assignmentId, studentId);
  const files = req.session.user.role === "teacher" && history.length
    ? history[0].files : uploadsFor(req.params.assignmentId, studentId);
  res.json({ files, history });
});

router.post("/assignment/:assignmentId/submit", requireLogin, requireRole("student"), (req, res) => {
  const check = requireFreeform(req.params.assignmentId);
  if (check.error) return res.status(check.status).json({ error: check.error });
  const { id: assignmentId, archived } = check.assignment;
  const studentId = req.session.user.id;
  if (archived || !rules.isActiveFor(assignmentId, studentId)) {
    return res.status(409).json({ error: "Задание недоступно для сдачи" });
  }

  const submit = db.transaction(() => {
    const files = uploadsFor(assignmentId, studentId);
    if (!files.length) return { error: "Сначала приложите хотя бы один файл" };
    const ids = files.map(f => f.id);
    const expected = req.body.fileIds;
    if (!Array.isArray(expected) || expected.length !== ids.length ||
        !ids.every((id, i) => expected[i] === id)) {
      return { error: "Список файлов изменился. Обновите страницу и проверьте вложения." };
    }
    const latest = db.prepare(`SELECT id, version_number FROM submissions
      WHERE assignment_id = ? AND student_id = ? ORDER BY version_number DESC LIMIT 1`)
      .get(assignmentId, studentId);
    if (latest) {
      const previous = db.prepare("SELECT upload_id FROM submitted_uploads WHERE submission_id = ? ORDER BY upload_id")
        .all(latest.id);
      if (previous.length === ids.length && previous.every((f, i) => f.upload_id === ids[i])) {
        return { error: "Эти файлы уже сданы" };
      }
    }
    const versionNumber = latest ? latest.version_number + 1 : 1;
    const submissionId = db.prepare(`INSERT INTO submissions
      (assignment_id, student_id, version_number, code, status, created_at)
      VALUES (?, ?, ?, '', 'submitted', strftime('%Y-%m-%d %H:%M:%f','now'))`)
      .run(assignmentId, studentId, versionNumber).lastInsertRowid;
    db.prepare(`INSERT INTO submitted_uploads
      (submission_id, upload_id, original_name, stored_name, size_bytes)
      SELECT ?, id, original_name, stored_name, size_bytes FROM submission_uploads
      WHERE assignment_id = ? AND student_id = ?`).run(submissionId, assignmentId, studentId);
    return { submissionId, versionNumber };
  });
  const result = submit.immediate();
  if (result.error) return res.status(409).json(result);
  progsnap.logEvent({
    eventType: progsnap.EventType.SUBMIT, subjectId: studentId, sessionId: req.sessionID,
    assignmentId, submissionId: result.submissionId, attempt: result.versionNumber,
  });
  res.json(result);
});

// Attach files. Existing files with the same name are replaced.
router.post(
  "/assignment/:assignmentId",
  requireLogin,
  requireRole("student"),
  (req, res) => {
    // Their study group was never given this assignment (see assignmentRules).
    if (!rules.isActiveFor(req.params.assignmentId, req.session.user.id)) {
      return res.status(409).json({
        error: "Это задание не требует выполнения вашей группой",
      });
    }
    const check = requireFreeform(req.params.assignmentId);
    if (check.error) return res.status(check.status).json({ error: check.error });

    const assignmentId = check.assignment.id;
    const studentId = req.session.user.id;
    const incoming = Array.isArray(req.body.files) ? req.body.files : [];
    if (incoming.length === 0) {
      return res.status(400).json({ error: "Нет файлов для загрузки" });
    }

    // Same-name uploads replace the old file rather than being refused.
    const existing = uploadsFor(assignmentId, studentId);
    const replacedNames = incoming
      .map((f) => String((f && f.name) || "").trim())
      .filter(Boolean);
    const keptCount = existing.filter(
      (f) => !replacedNames.includes(f.originalName)
    ).length;

    if (keptCount + incoming.length > storage.MAX_STUDENT_FILES) {
      return res.status(400).json({
        error: `Можно приложить не больше ${storage.MAX_STUDENT_FILES} файлов. Уже приложено: ${existing.length}.`,
      });
    }

    let stored = [];
    try {
      stored = storage.storeStudentFiles(incoming);
    } catch (err) {
      if (err instanceof storage.UploadError) {
        return res.status(400).json({ error: err.message });
      }
      throw err;
    }

    try {
      const replaced = [];
      const save = db.transaction(() => {
        const findSame = db.prepare(
          `SELECT id, stored_name FROM submission_uploads
           WHERE assignment_id = ? AND student_id = ? AND original_name = ?`
        );
        const remove = db.prepare("DELETE FROM submission_uploads WHERE id = ?");
        const insert = db.prepare(
          `INSERT INTO submission_uploads
             (assignment_id, student_id, original_name, stored_name, size_bytes)
           VALUES (?, ?, ?, ?, ?)`
        );

        for (const file of stored) {
          const same = findSame.get(assignmentId, studentId, file.originalName);
          if (same) {
            remove.run(same.id);
            replaced.push(same.stored_name);
          }
          insert.run(
            assignmentId,
            studentId,
            file.originalName,
            file.storedName,
            file.size
          );
        }
      });

      save();
      replaced.forEach(discardIfUnsubmitted);
      res.json({ files: uploadsFor(assignmentId, studentId) });
    } catch (err) {
      stored.forEach((f) => storage.removeFile(f.storedName));
      throw err;
    }
  }
);

// Students remove their own attachments. Teachers can read them but not
// delete them - the work belongs to the student.
router.delete("/:id", requireLogin, requireRole("student"), (req, res) => {
  const file = db
    .prepare("SELECT * FROM submission_uploads WHERE id = ?")
    .get(req.params.id);
  if (!file) return res.status(404).json({ error: "Файл не найден" });
  if (file.student_id !== req.session.user.id) {
    return res.status(403).json({ error: "Это не ваш файл" });
  }

  db.prepare("DELETE FROM submission_uploads WHERE id = ?").run(file.id);
  discardIfUnsubmitted(file.stored_name);
  res.json({ files: uploadsFor(file.assignment_id, file.student_id) });
});

router.get("/:id/download", requireLogin, (req, res) => {
  const file = db
    .prepare(`SELECT student_id, original_name, stored_name FROM submission_uploads WHERE id = ?
      UNION ALL
      SELECT s.student_id, f.original_name, f.stored_name FROM submitted_uploads f
      JOIN submissions s ON s.id = f.submission_id WHERE f.upload_id = ? LIMIT 1`)
    .get(req.params.id, req.params.id);
  if (!file) return res.status(404).json({ error: "Файл не найден" });

  if (
    req.session.user.role !== "teacher" &&
    file.student_id !== req.session.user.id
  ) {
    return res.status(403).json({ error: "Это не ваш файл" });
  }

  const fullPath = storage.pathForStoredName(file.stored_name);
  if (!fullPath) return res.status(404).json({ error: "Файл не найден" });

  res.download(fullPath, file.original_name, (err) => {
    if (err && !res.headersSent) {
      res.status(404).json({ error: "Файл отсутствует на диске" });
    }
  });
});

module.exports = router;
