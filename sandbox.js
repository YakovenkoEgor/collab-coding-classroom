const { spawn } = require("child_process");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { Limiter, QueueFullError } = require("./queue");
const projectFiles = require("./projectFiles");
const mirror = require("./mirror");

// ---------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------
const DOCKER_IMAGE = process.env.SANDBOX_IMAGE || "eclipse-temurin:21-jdk";
const TIME_LIMIT_SECONDS = parseInt(process.env.SANDBOX_TIME_LIMIT || "30", 10);
const MEMORY_LIMIT = process.env.SANDBOX_MEMORY_LIMIT || "512m";
const JVM_HEAP = process.env.SANDBOX_JVM_HEAP || "256m";
const CPUS = process.env.SANDBOX_CPUS || "1";
const PIDS_LIMIT = process.env.SANDBOX_PIDS_LIMIT || "64";

// How many sandbox runs may happen at the same time. Everything else waits.
const SLOTS = parseInt(process.env.SANDBOX_SLOTS || "4", 10);
const MAX_QUEUE = parseInt(process.env.SANDBOX_MAX_QUEUE || "60", 10);

// Student code runs as an unprivileged user inside the container. 65534 is
// "nobody" on the Temurin image; it owns nothing, so a compromise of the JVM
// lands on an account with no rights rather than on root.
const RUN_AS_USER = process.env.SANDBOX_USER || "65534:65534";

// Open files per container. Comfortably above what a JVM needs (~60) and far
// below anything that could exhaust the host.
const NOFILE_LIMIT = process.env.SANDBOX_NOFILE || "256";

// Where a run's working directory is created. It is the one writable mount a
// program gets, and unlike /tmp inside the container it cannot be given
// noexec through Docker - a bind mount inherits the mount options of its
// source on the host instead. Point this at a directory on a filesystem
// mounted noexec (and the container can no longer execute anything a program
// drops there); leave it unset for the system temp directory.
const WORK_BASE = process.env.SANDBOX_WORK_BASE || os.tmpdir();

// Node-side safety-net timeout (a bit longer than the in-container timeout,
// in case Docker itself hangs, e.g. pulling an image).
const NODE_TIMEOUT_MS = (TIME_LIMIT_SECONDS + 15) * 1000;

// Security flags shared by both the compile and the run container.
// --cap-drop=ALL           strips every Linux capability, including the ones
//                          Docker grants by default (CHOWN, SETUID, NET_RAW…)
// --security-opt           blocks setuid binaries from regaining privileges
// --user                   never run student code as root
// --ulimit nofile          bounds file descriptors
//
// Deliberately NOT using --ulimit nproc: that limit is counted per UID across
// the whole host, so with several containers sharing uid 65534 they would
// exhaust it collectively and fail at random. --pids-limit does the same job
// correctly, per container, through cgroups.
const HARDENING_FLAGS = [
  `--user=${RUN_AS_USER}`,
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  `--pids-limit=${PIDS_LIMIT}`,
  `--ulimit=nofile=${NOFILE_LIMIT}:${NOFILE_LIMIT}`,
];

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

// `docker` exists but the daemon is down: the command exits non-zero with a
// connection error. Without this check that surfaces to the student as a
// compilation error with a Docker message in it.
function isDockerUnavailable(stderr) {
  return /failed to connect to the docker API|cannot connect to the docker daemon|error during connect|docker daemon is not running/i.test(
    stderr || ""
  );
}

function makeTempDir(prefix, base = os.tmpdir()) {
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

// Removing the directory can fail right after the container exits: on Windows
// the Docker file-sharing layer may still hold a handle for a moment. Retry a
// few times before giving up, and say so if it never works - a silently
// swallowed error here leaves the student's source lying around in the temp
// folder for good.
function cleanupDir(dir, attempt = 0) {
  fs.rm(dir, { recursive: true, force: true }, (err) => {
    if (!err) return;
    // Backs off up to ~30 seconds in total. Docker Desktop on Windows can
    // hold the bind mount well past the container's exit; on Linux the first
    // attempt succeeds.
    if (attempt < 7) {
      setTimeout(() => cleanupDir(dir, attempt + 1), 500 * 2 ** attempt);
      return;
    }
    console.warn(`[sandbox] could not remove temp dir ${dir}: ${err.message}`);
  });
}

// Stops the container itself. Killing the `docker run` client is not enough:
// the daemon owns the container, so the client dying leaves it running until
// its own `timeout` fires. `docker kill` removes it right away (--rm cleans up).
function killContainer(name) {
  try {
    const killer = spawn("docker", ["kill", name], { stdio: "ignore" });
    killer.on("error", () => {});
  } catch {
    // Nothing more we can do from here; the in-container timeout is the backstop.
  }
}

// Runs a docker command, optionally piping stdin, with a hard Node-side
// timeout as a safety net on top of the in-container `timeout` command.
// `containerName` is what gets killed when that safety net fires.
function runDocker(args, stdin, containerName) {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let clientKillTimer = null;

    // Stop the container, then - only if the client somehow hangs around
    // afterwards - stop the client too.
    const stopEverything = () => {
      if (settled) return;
      killContainer(containerName);
      if (!clientKillTimer) {
        clientKillTimer = setTimeout(() => {
          if (!settled) child.kill("SIGKILL");
        }, 5000);
      }
    };

    const killTimer = setTimeout(stopEverything, NODE_TIMEOUT_MS);

    child.stdin.on("error", () => {}); // A process may exit before reading all its input.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d.toString();
      // Guard against runaway output filling memory
      if (stdout.length > 200_000) stopEverything();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 200_000) stopEverything();
    });

    child.on("error", (err) => {
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(clientKillTimer);
      resolve({
        exitCode: -1,
        stdout,
        stderr: `Failed to run Docker: ${err.message}. Is Docker installed and running?`,
        timedOut: false,
      });
    });

    child.on("close", (code, signal) => {
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(clientKillTimer);
      resolve({
        exitCode: code,
        stdout,
        stderr,
        // 124 is the exit code `timeout` uses when it kills the process
        timedOut: code === 124 || signal === "SIGKILL",
      });
    });

    if (stdin !== undefined && stdin !== null) {
      child.stdin.write(stdin);
    }
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------
// Project helpers
// ---------------------------------------------------------------------

// Only plain Java source names. This is a security boundary as much as a
// convenience one: the name becomes a path inside the mounted directory, so
// anything with a slash or ".." must never get through.
const JAVA_FILENAME = /^[A-Za-z_][A-Za-z0-9_]*\.java$/;

function isValidJavaFilename(name) {
  return typeof name === "string" && JAVA_FILENAME.test(name);
}

// javac puts a class from `package a.b;` into a/b/, and java then needs the
// fully qualified name. Comments and strings are not parsed - a declaration
// that isn't the real one would be unusual enough to not be worth the
// machinery.
function packageOf(source) {
  const match = /^[ \t]*package[ \t]+([A-Za-z_][A-Za-z0-9_.]*)[ \t]*;/m.exec(
    String(source || "")
  );
  return match ? match[1] : null;
}

// The class to hand to `java`: "Main", or "tools.Main" when the file declares
// a package.
function entryClassName(file) {
  const className = file.filename.replace(/\.java$/, "");
  const pkg = packageOf(file.content);
  return pkg ? `${pkg}.${className}` : className;
}

class SandboxError extends Error {}

// Every sandbox run in the process goes through this.
const limiter = new Limiter(SLOTS, MAX_QUEUE);

// ---------------------------------------------------------------------
// Public API - mirrors the shape the rest of the app expects
// (stdout, stderr, compileOutput, status, time, memory)
// ---------------------------------------------------------------------

// Compiles every file in the project and runs the one the student picked,
// the way an IDE runs the file that's currently open.
// files: [{ filename, content }], entryFilename: which one holds main().
// Checks the project and returns its entry file. Throws SandboxError with a
// message meant for the student. Shared by batch and interactive runs.
function validateProject(files, entryFilename) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new SandboxError("В проекте нет файлов");
  }

  // Sources are compiled; data files are only mounted next to the running
  // program. The two have different name rules (see projectFiles.js).
  let dataCount = 0;
  let dataBytes = 0;
  for (const file of files) {
    if (projectFiles.isJavaFile(file.filename)) {
      if (!isValidJavaFilename(file.filename)) {
        throw new SandboxError(
          `«${file.filename}» — недопустимое имя файла Java (ожидается что-то вроде Main.java)`
        );
      }
      continue;
    }
    if (!projectFiles.isSafeDataFilename(file.filename)) {
      throw new SandboxError(
        `«${file.filename}» — недопустимое имя файла: буквы, цифры, точка, дефис и подчёркивание, без папок`
      );
    }
    dataCount += 1;
    dataBytes += projectFiles.decodeContent(file).length;
  }

  if (dataCount > projectFiles.MAX_DATA_FILES) {
    throw new SandboxError(
      `В проекте не больше ${projectFiles.MAX_DATA_FILES} файлов данных`
    );
  }
  if (dataBytes > projectFiles.MAX_DATA_TOTAL_BYTES) {
    throw new SandboxError(
      `Файлы данных в сумме больше ${Math.round(
        projectFiles.MAX_DATA_TOTAL_BYTES / 1024
      )} КБ`
    );
  }
  if (!files.some((f) => projectFiles.isJavaFile(f.filename))) {
    throw new SandboxError("В проекте нет файла .java, который можно запустить");
  }
  // Compared case-insensitively on purpose. Linux would happily keep both
  // Main.java and main.java and then fail deep inside javac, while Windows
  // silently overwrites one with the other - neither is a useful answer for
  // the student, so refuse the pair outright.
  const seen = new Map();
  for (const file of files) {
    const key = file.filename.toLowerCase();
    if (seen.has(key)) {
      throw new SandboxError(
        seen.get(key) === file.filename
          ? `Файл с именем ${file.filename} уже есть в проекте`
          : `«${file.filename}» и «${seen.get(key)}» различаются только регистром — дайте им разные имена`
      );
    }
    seen.set(key, file.filename);
  }

  const entry = files.find((f) => f.filename === entryFilename);
  if (!entry) {
    throw new SandboxError(`Файл запуска «${entryFilename}» не входит в проект`);
  }
  if (!projectFiles.isJavaFile(entry.filename)) {
    throw new SandboxError(
      `«${entry.filename}» — файл данных, запуск должен начинаться с файла .java`
    );
  }
  return entry;
}

// Turns a failed compile into the result shape the app shows, or null when
// compilation succeeded.
function compileFailure(compileResult) {
  if (compileResult.exitCode === 125 || compileResult.exitCode === -1 || isDockerUnavailable(compileResult.stderr)) {
    return {
      stdout: "",
      stderr:
        compileResult.exitCode === -1
          ? compileResult.stderr
          : "Песочница недоступна: на сервере не запущен Docker. Сообщите преподавателю.",
      compileOutput: "",
      status: "Sandbox Error",
    };
  }
  if (compileResult.timedOut) {
    return {
      stdout: "",
      stderr: "",
      compileOutput: "Компиляция не уложилась в отведённое время.",
      status: "Compilation Time Limit Exceeded",
    };
  }
  if (compileResult.exitCode !== 0) {
    return {
      stdout: "",
      stderr: "",
      compileOutput: compileResult.stderr || "Компиляция не удалась.",
      status: "Compilation Error",
    };
  }
  return null;
}

// Which Docker network a run joins. By default none at all; an assignment
// that is allowed the file mirror joins the mirror's internal network, which
// is brought up on demand (see mirror.js).
async function resolveNetwork(options = {}) {
  if (!options.mirror) return "none";
  try {
    await mirror.ensureUp();
  } catch (err) {
    throw new SandboxError(
      `Файловое зеркало недоступно, запуск с доступом к файлам невозможен: ${err.message}`
    );
  }
  return mirror.NETWORK;
}

async function runJavaProject(files, entryFilename, stdin = "", options = {}) {
  const entry = validateProject(files, entryFilename);
  const network = await resolveNetwork(options);

  // Validation above is free; everything below starts containers, so it waits
  // for a slot. Callers see nothing but a slower response.
  return limiter.run(() => runProjectInSlot(files, entry, stdin, network));
}

// Writes the project into a pair of temp directories the containers mount.
// The container runs as an unprivileged user (see RUN_AS_USER), which is
// nobody on the host either. mkdtemp creates directories as 0700 and the
// umask may make files 0600, so without the chmods the container cannot even
// enter /code - javac then reports the source as "file not found".
function prepareProjectDirs(files) {
  const codeDir = makeTempDir("javasandbox-src-");
  const outDir = makeTempDir("javasandbox-out-");

  fs.chmodSync(codeDir, 0o755);
  for (const file of files.filter((f) => projectFiles.isJavaFile(f.filename))) {
    const target = path.join(codeDir, file.filename);
    fs.writeFileSync(target, file.content ?? "", "utf8");
    fs.chmodSync(target, 0o644);
  }
  // javac writes the .class files here as the container user, so this one
  // has to be writable by them too.
  fs.chmodSync(outDir, 0o777);

  return { codeDir, outDir, workDir: prepareWorkDir(files) };
}

function prepareWorkDir(files) {
  const workDir = makeTempDir("javasandbox-work-", WORK_BASE);
  // The program's working directory. The data files of the project start here,
  // and the program may read them, rewrite them and create new ones - which is
  // the whole point of mounting it read-write. 0666 on the files, not 0644:
  // the container user has to be able to overwrite a file it does not own.
  fs.chmodSync(workDir, 0o777);
  for (const file of files.filter((f) => !projectFiles.isJavaFile(f.filename))) {
    const target = path.join(workDir, file.filename);
    fs.writeFileSync(target, projectFiles.decodeContent(file));
    fs.chmodSync(target, 0o666);
  }

  return workDir;
}

// What the program left in its working directory, in the shape the editor
// uses. This is how a file written during a run gets back into the project -
// and so into the next run and into the saved version.
//
// Anything oversized is left out with a note rather than silently dropped;
// a runaway loop writing a huge file should not quietly produce a project
// that behaves differently next time.
function readWorkDir(workDir) {
  const files = [];
  const warnings = [];
  let total = 0;

  let names;
  try {
    names = fs.readdirSync(workDir).sort();
  } catch (err) {
    return { files, warnings: [`could not read the working directory: ${err.message}`] };
  }

  for (const name of names) {
    if (files.length >= projectFiles.MAX_DATA_FILES) {
      warnings.push(
        `only the first ${projectFiles.MAX_DATA_FILES} files were kept - the rest were discarded`
      );
      break;
    }

    const full = path.join(workDir, name);
    let stat;
    try {
      // lstat, not stat: a symlink the program created must not be followed
      // out of the directory.
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      warnings.push(`"${name}" is not a regular file and was discarded`);
      continue;
    }
    if (!projectFiles.isSafeDataFilename(name)) {
      warnings.push(`"${name}" has a name the project cannot store and was discarded`);
      continue;
    }
    if (stat.size > projectFiles.MAX_DATA_FILE_BYTES) {
      warnings.push(
        `"${name}" is ${Math.round(stat.size / 1024)} KB, over the ${Math.round(
          projectFiles.MAX_DATA_FILE_BYTES / 1024
        )} KB limit, and was discarded`
      );
      continue;
    }
    if (total + stat.size > projectFiles.MAX_DATA_TOTAL_BYTES) {
      warnings.push(
        `the data files went over ${Math.round(
          projectFiles.MAX_DATA_TOTAL_BYTES / 1024
        )} KB in total - "${name}" and anything after it were discarded`
      );
      break;
    }

    try {
      const buffer = fs.readFileSync(full);
      total += buffer.length;
      files.push({ filename: name, ...projectFiles.encodeContent(buffer) });
    } catch (err) {
      warnings.push(`"${name}" could not be read back: ${err.message}`);
    }
  }

  return { files, warnings };
}

function buildCompileArgs(codeDir, outDir, files, containerName) {
  return [
    "run",
    "--rm",
    `--name=${containerName}`,
    "--network=none",
    `--memory=${MEMORY_LIMIT}`,
    `--cpus=${CPUS}`,
    ...HARDENING_FLAGS,
    // javac needs somewhere to work; the image's own filesystem stays intact
    // because everything it writes goes to the mounted /out.
    "--tmpfs=/tmp:rw,noexec,nosuid,size=32m",
    "-v",
    `${codeDir}:/code:ro`,
    "-v",
    `${outDir}:/out:rw`,
    DOCKER_IMAGE,
    "timeout",
    String(TIME_LIMIT_SECONDS),
    "javac",
    // Every file is passed explicitly - there's no shell in the container
    // to expand a wildcard. Data files are not sources and are not here:
    // they go to the working directory of the run instead.
    ...files
      .filter((f) => projectFiles.isJavaFile(f.filename))
      .map((f) => `/code/${f.filename}`),
    "-d",
    "/out",
  ];
}

// `pty: true` runs the program under a pseudo-terminal allocated inside the
// container by `script`. That is what makes an interactive run look like a
// console in an IDE: stderr is interleaved into the same stream at the right
// moment, and what the student types is echoed exactly where they typed it.
// A host-side TTY (`docker run -it`) is not an option here - the CLI refuses
// it when its own stdin is a pipe, which it always is under Node.
function buildRunArgs(
  outDir,
  workDir,
  entry,
  containerName,
  timeLimitSeconds,
  { pty = false, network = "none" } = {}
) {
  const javaCommand = [
    "java",
    `-Xmx${JVM_HEAP}`,
    "-cp",
    "/out",
    entryClassName(entry),
  ];

  // Safe to hand to a shell: the class name comes from a validated file name
  // and an equally validated package declaration, so it cannot carry
  // metacharacters.
  const command = pty
    ? ["script", "-qec", javaCommand.join(" "), "/dev/null"]
    : javaCommand;

  return [
    "run",
    "--rm",
    "-i",
    `--name=${containerName}`,
    // "none" unless the assignment allows the file mirror, in which case the
    // run joins an internal network whose only host is that mirror.
    `--network=${network}`,
    `--memory=${MEMORY_LIMIT}`,
    `--memory-swap=${MEMORY_LIMIT}`,
    `--cpus=${CPUS}`,
    ...HARDENING_FLAGS,
    "--read-only",
    // noexec matters: without it student code can drop a native binary in
    // /tmp and run it, stepping straight outside "this is only Java".
    "--tmpfs=/tmp:rw,noexec,nosuid,size=32m",
    "-v",
    `${outDir}:/out:ro`,
    // The program's working directory: the project's data files, writable.
    // With -w it is also where a relative path lands, so new File("out.txt")
    // behaves the way it does in an IDE instead of hitting the read-only root.
    "-v",
    `${workDir}:/work:rw`,
    "-w",
    "/work",
    DOCKER_IMAGE,
    "timeout",
    String(timeLimitSeconds),
    ...command,
  ];
}

async function executeCompiled(outDir, workDir, entry, stdin, network, collectFiles) {
  // ---- Step 2: run ----
  const runName = `jc-run-${crypto.randomBytes(8).toString("hex")}`;
  const runArgs = buildRunArgs(outDir, workDir, entry, runName, TIME_LIMIT_SECONDS, {
    network,
  });

  const runResult = await runDocker(runArgs, stdin, runName);

  if (runResult.exitCode === -1 || runResult.exitCode === 125 || isDockerUnavailable(runResult.stderr)) {
    return {
      stdout: "",
      stderr:
        runResult.exitCode === -1
          ? runResult.stderr
          : "Песочница недоступна: на сервере не запущен Docker. Сообщите преподавателю.",
      compileOutput: "",
      status: "Sandbox Error",
    };
  }

  // Files the program wrote - collected even when it crashed or ran out of
  // time, because a half-written file is often exactly what explains why.
  const work = collectFiles ? readWorkDir(workDir) : {};

  if (runResult.timedOut) {
    return {
      stdout: runResult.stdout,
      stderr: "Превышено время выполнения.",
      compileOutput: "",
      status: "Time Limit Exceeded",
      ...work,
    };
  }

  if (runResult.exitCode !== 0) {
    return {
      stdout: runResult.stdout,
      stderr: runResult.stderr || `Программа завершилась с кодом ${runResult.exitCode}`,
      compileOutput: "",
      status: "Runtime Error",
      ...work,
    };
  }

  return {
    stdout: runResult.stdout,
    stderr: runResult.stderr,
    compileOutput: "",
    status: "Accepted",
    ...work,
  };
}

// Compile once, then mount the same read-only classes and a fresh working
// directory per case. Only stdin crosses into the sandbox, never the answers.
async function runJavaTests(files, filename, inputs, options = {}) {
  const entry = validateProject(files, filename);
  const network = await resolveNetwork(options);
  return limiter.run(async () => {
    const { codeDir, outDir, workDir } = prepareProjectDirs(files);
    try {
      const name = `jc-build-${crypto.randomBytes(8).toString("hex")}`;
      const args = buildCompileArgs(codeDir, outDir, files, name);
      const failure = compileFailure(await runDocker(args, undefined, name));
      if (failure) return [failure];
      const results = [];
      for (const input of inputs) {
        const dir = results.length ? prepareWorkDir(files) : workDir;
        try {
          const result = await executeCompiled(outDir, dir, entry, input, network, false);
          results.push(result);
          if (result.status !== "Accepted") break;
        } finally {
          if (dir !== workDir) cleanupDir(dir);
        }
      }
      return results;
    } finally {
      cleanupDir(codeDir);
      cleanupDir(outDir);
      cleanupDir(workDir);
    }
  });
}

async function runProjectInSlot(files, entry, stdin, network = "none") {
  const { codeDir, outDir, workDir } = prepareProjectDirs(files);

  try {
    // ---- Step 1: compile ----
    const compileName = `jc-build-${crypto.randomBytes(8).toString("hex")}`;
    const compileArgs = buildCompileArgs(codeDir, outDir, files, compileName);

    const compileResult = await runDocker(compileArgs, undefined, compileName);

    const failure = compileFailure(compileResult);
    if (failure) return failure;

    return await executeCompiled(outDir, workDir, entry, stdin, network, true);
  } finally {
    cleanupDir(codeDir);
    cleanupDir(outDir);
    cleanupDir(workDir);
  }
}

// ---------------------------------------------------------------------
// Interactive runs
//
// The batch path above pipes all input in at once and closes stdin. Here the
// container stays alive with stdin open, output is streamed as it appears,
// and the student types values while the program is running - the way a real
// console behaves.
//
// A program waiting for a human uses no CPU, so these get their own, larger
// pool: they are bounded by memory rather than by cores.
// ---------------------------------------------------------------------

const INTERACTIVE_SLOTS = parseInt(process.env.SANDBOX_INTERACTIVE_SLOTS || "12", 10);
const INTERACTIVE_MAX_SECONDS = parseInt(
  process.env.SANDBOX_INTERACTIVE_MAX_SECONDS || "300",
  10
);
// Killed if nothing happens for this long - a student who walks away should
// not hold a container until the hard limit.
const INTERACTIVE_IDLE_SECONDS = parseInt(
  process.env.SANDBOX_INTERACTIVE_IDLE_SECONDS || "120",
  10
);
const INTERACTIVE_OUTPUT_CAP = 200_000;

const interactiveLimiter = new Limiter(INTERACTIVE_SLOTS, MAX_QUEUE);

class InteractiveSession extends EventEmitter {
  constructor() {
    super();
    this.id = crypto.randomBytes(12).toString("hex");
    this.containerName = `jc-int-${crypto.randomBytes(8).toString("hex")}`;
    this.finished = false;
    this.outputLength = 0;
    this.child = null;
    this.release = null;
    this.dirs = null;
    this.idleTimer = null;
    this.hardTimer = null;
  }

  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => this.finish("Остановлено: долго не было активности."),
      INTERACTIVE_IDLE_SECONDS * 1000
    );
  }

  // A line typed by the student. Newline is added here so the client doesn't
  // have to think about it. Nothing is echoed back from this side - the
  // pseudo-terminal inside the container does that, and it knows the exact
  // place in the output where the text belongs.
  write(text) {
    if (this.finished || !this.child || !this.child.stdin.writable) return false;
    this.child.stdin.write(String(text).replace(/[\r\n]/g, "") + "\n");
    this.touch();
    return true;
  }

  stop() {
    this.finish("Остановлено.");
  }

  finish(reason) {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);
    killContainer(this.containerName);
    if (this.child) {
      try {
        this.child.stdin.end();
      } catch {
        // already gone
      }
    }
    // Read what the program left behind before the directory goes away: this
    // is the only chance to get a file it wrote back into the project.
    let work = { files: [], warnings: [] };
    if (this.dirs) {
      work = readWorkDir(this.dirs.workDir);
      cleanupDir(this.dirs.codeDir);
      cleanupDir(this.dirs.outDir);
      cleanupDir(this.dirs.workDir);
      this.dirs = null;
    }
    if (this.release) {
      this.release();
      this.release = null;
    }
    this.emit("exit", { reason, files: work.files, warnings: work.warnings });
  }
}

// Compiles the project, then starts it with stdin left open.
// Resolves with { ok: false, result } when compilation fails, so the caller
// can show the same errors as a batch run, or { ok: true, session }.
async function startInteractiveRun(files, entryFilename, options = {}) {
  const entry = validateProject(files, entryFilename);
  const network = await resolveNetwork(options);

  // Compilation is a short CPU burst - it belongs in the regular pool.
  const { codeDir, outDir, workDir } = prepareProjectDirs(files);
  const compileName = `jc-build-${crypto.randomBytes(8).toString("hex")}`;
  const compileResult = await limiter.run(() =>
    runDocker(buildCompileArgs(codeDir, outDir, files, compileName), undefined, compileName)
  );

  const failure = compileFailure(compileResult);
  if (failure) {
    cleanupDir(codeDir);
    cleanupDir(outDir);
    cleanupDir(workDir);
    return { ok: false, result: failure };
  }

  const session = new InteractiveSession();
  session.dirs = { codeDir, outDir, workDir };

  // The run holds an interactive slot until the program ends.
  try {
    session.release = await interactiveLimiter.acquire();
  } catch (err) {
    cleanupDir(codeDir);
    cleanupDir(outDir);
    cleanupDir(workDir);
    throw err;
  }

  const args = buildRunArgs(
    outDir,
    workDir,
    entry,
    session.containerName,
    INTERACTIVE_MAX_SECONDS,
    { pty: true, network }
  );
  const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
  session.child = child;

  // Under the pty everything - program output, error output and the echo of
  // what was typed - arrives on one stream, already in the right order. The
  // terminal ends lines with CRLF; strip the CR so the browser sees plain
  // newlines.
  const forward = (chunk) => {
    const text = chunk.toString().replace(/\r\n/g, "\n");
    session.outputLength += text.length;
    if (session.outputLength > INTERACTIVE_OUTPUT_CAP) {
      session.finish("Остановлено: программа вывела слишком много текста.");
      return;
    }
    session.touch();
    session.emit("output", text);
  };

  child.stdout.on("data", forward);
  // Empty in practice with the pty, but a Docker-level failure still lands here.
  child.stderr.on("data", forward);

  child.on("error", (err) => {
    session.emit("output", `Не удалось запустить Docker: ${err.message}\n`);
    session.finish("Ошибка песочницы.");
  });

  child.on("close", (code) => {
    session.finish(
      code === 124
        ? "Превышено время выполнения."
        : code === 0
          ? "Программа завершена."
          : `Программа завершилась с кодом ${code}.`
    );
  });

  session.hardTimer = setTimeout(
    () => session.finish("Превышено время выполнения."),
    (INTERACTIVE_MAX_SECONDS + 10) * 1000
  );
  session.touch();

  return { ok: true, session };
}

// Single-file convenience wrapper, kept so older callers keep working.
async function runJavaCode(sourceCode, stdin = "") {
  return runJavaProject(
    [{ filename: "Main.java", content: sourceCode }],
    "Main.java",
    stdin
  );
}

module.exports = {
  runJavaProject,
  runJavaTests,
  runJavaCode,
  startInteractiveRun,
  SandboxError,
  QueueFullError,
  isValidJavaFilename,
  validateProject,
  readWorkDir,
  // Exposed so the container setup can be inspected without starting Docker -
  // which mounts a run gets and how the project is laid out on disk.
  prepareProjectDirs,
  buildRunArgs,
  INTERACTIVE_IDLE_SECONDS,
  INTERACTIVE_MAX_SECONDS,
  // For monitoring: how busy the sandbox is right now.
  sandboxStats: () => ({
    batch: limiter.stats(),
    interactive: interactiveLimiter.stats(),
  }),
};
