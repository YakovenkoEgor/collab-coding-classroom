const router = require("express").Router();
const db = require("../db/database");
const storage = require("../storage");
const { DATA_EXTENSIONS } = require("../projectFiles");
const { knownGroups } = require("../assignmentRules");
const { requireLogin, requireRole } = require("../middleware/auth");

const allowed = [...new Set([
  ...storage.ALLOWED_EXTENSIONS, ".odp", ".ods",
  ...DATA_EXTENSIONS.map((ext) => "." + ext),
])];
const filesFor = db.prepare(`SELECT id, original_name AS name, size, stored_name AS storedName
  FROM material_files WHERE material_id = ? ORDER BY id`);

router.use(requireLogin);
router.get("/", (req, res) => {
  // Groups describe the intended audience. Everyone in the course can read.
  const materials = db.prepare("SELECT * FROM materials ORDER BY id DESC").all()
    .map(({ id, topic, description, groups_json }) => ({
      id, topic, description, groups: JSON.parse(groups_json),
      files: filesFor.all(id).map(({ id, name, size }) => ({ id, name, size })),
    }));
  res.json({ materials });
});

router.get("/:id/files/:fileId/download", (req, res) => {
  const file = db.prepare(`SELECT original_name, stored_name FROM material_files
    WHERE material_id = ? AND id = ?`).get(req.params.id, req.params.fileId);
  if (!file) return res.status(404).json({ error: "Файл не найден" });
  res.set("X-Content-Type-Options", "nosniff");
  res.download(storage.pathForStoredName(file.stored_name), file.original_name, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: "Файл отсутствует на диске" });
  });
});

router.use(requireRole("teacher"));
router.get("/count", (req, res) => {
  res.json(db.prepare("SELECT COUNT(*) AS count FROM materials").get());
});
router.get("/options", (req, res) => {
  res.json({ groups: knownGroups(), allowed });
});

function save(req, res) {
  let id = req.params.id;
  const previous = id && db.prepare("SELECT * FROM materials WHERE id = ?").get(id);
  if (id && !previous) return res.status(404).json({ error: "Материал не найден" });

  const { topic, description = "", groups = [], files = [], removeIds = [] } = req.body;
  const fail = (error) => res.status(400).json({ error });
  if (typeof topic !== "string" || !topic.trim()) return fail("Укажите тему");
  if (typeof description !== "string") return fail("Проверьте описание");
  const choices = new Set([...knownGroups(), ...(previous ? JSON.parse(previous.groups_json) : [])]);
  if (!Array.isArray(groups) || groups.some(g => !choices.has(g))) {
    return fail("Проверьте выбранные группы");
  }
  const existing = previous ? filesFor.all(id) : [];
  if (!Array.isArray(files) || files.some(f => !f || typeof f.name !== "string") ||
      !Array.isArray(removeIds) || removeIds.some(n => !existing.some(f => f.id === n))) {
    return fail("Проверьте список файлов");
  }
  const removed = existing.filter(f => removeIds.includes(f.id));
  if (existing.length - removed.length + files.length > storage.MAX_FILES_PER_ASSIGNMENT) {
    return fail(`Можно прикрепить не более ${storage.MAX_FILES_PER_ASSIGNMENT} файлов`);
  }

  // Write replacements first. Only discard old files after a successful commit.
  let added = [];
  try {
    added = storage.storeFiles(files, { allowed });
    db.transaction(() => {
      const values = [topic.trim(), description, JSON.stringify([...new Set(groups)])];
      if (previous) {
        db.prepare("UPDATE materials SET topic=?, description=?, groups_json=? WHERE id=?")
          .run(...values, id);
      } else {
        id = db.prepare("INSERT INTO materials(topic, description, groups_json) VALUES (?, ?, ?)")
          .run(...values).lastInsertRowid;
      }
      const del = db.prepare("DELETE FROM material_files WHERE material_id=? AND id=?");
      for (const f of removed) del.run(id, f.id);
      const insert = db.prepare(`INSERT INTO material_files
        (material_id, original_name, stored_name, size) VALUES (?, ?, ?, ?)`);
      for (const f of added) insert.run(id, f.originalName, f.storedName, f.size);
    })();
  } catch (err) {
    added.forEach(f => storage.removeFile(f.storedName));
    if (err instanceof storage.UploadError) return fail(err.message);
    throw err;
  }
  removed.forEach(f => storage.removeFile(f.storedName));
  res.json({ id: Number(id) });
}

router.post("/", save);
router.put("/:id", save);
router.delete("/:id", (req, res) => {
  const files = filesFor.all(req.params.id);
  if (!db.prepare("DELETE FROM materials WHERE id=?").run(req.params.id).changes) {
    return res.status(404).json({ error: "Материал не найден" });
  }
  files.forEach(f => storage.removeFile(f.storedName));
  res.json({ ok: true });
});

module.exports = router;
