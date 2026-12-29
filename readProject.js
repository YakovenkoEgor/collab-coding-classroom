const { SandboxError } = require("./sandbox");
const projectFiles = require("./projectFiles");
const MAX_FILES_PER_PROJECT = 20;

// Normalises what the client sent into a file list plus an entry file.
// Older single-file callers ({ code }) are still accepted.
function readProject(body) {
  if (Array.isArray(body.files) && body.files.length > 0) {
    if (body.files.length > MAX_FILES_PER_PROJECT) {
      throw new SandboxError(
        `В проекте не больше ${MAX_FILES_PER_PROJECT} файлов`
      );
    }
    const files = body.files.map((f) => ({
      filename: String(f?.filename || "").trim(),
      content: typeof f?.content === "string" ? f.content : "",
      // Data files that aren't text travel base64; sources are always text.
      encoding: projectFiles.normalizeEncoding(f?.encoding),
    }));
    const entry =
      body.entry && files.some((f) => f.filename === body.entry)
        ? body.entry
        : files[0].filename;
    return { files, entry };
  }

  if (typeof body.code === "string" && body.code.length > 0) {
    return {
      files: [{ filename: "Main.java", content: body.code, encoding: "text" }],
      entry: "Main.java",
    };
  }

  throw new SandboxError("Нечего запускать: нет кода");
}

module.exports = readProject;
