// shared-boot preload (contract C10, addendum 2, rules K7 to K14).
//
//   node --import=/abs/path/preload.mjs program.mjs        or NODE_OPTIONS=--import=/abs/path/preload.mjs
//   SHARED_BOOT_CACHE_ROOT=/abs/dir     root of the keyed cache directories; unset or empty: nothing is done
//   SHARED_BOOT_TREES=/abs/a:/abs/b     the trees that hold the code; unset or empty: the directory of the program
//   SHARED_BOOT_KEY=stat|content        what the key is made of; anything but content is stat
//
// Before the program is loaded it turns Node's compile cache on in a directory that belongs to exactly this
// state of the code. Node itself accepts a cache entry when the source has the same length and CRC-32; a
// changed file that keeps both would be served stale. Here a changed file means another directory.
//   stat:    the key is what the file system says about every file: size, modification time, inode change
//            time, inode, device. Nothing is read. A program without root rights cannot change a file and
//            keep its inode change time. The list is stored in the directory (file STAMP) and compared
//            byte for byte; the directory name is only a way to find it.
//   content: the key is the SHA-256 of every file (the lines of rule K2, the same directory cache_dir.py
//            prints). Every file is read at every start.
// A program that does not live in the trees is left alone. If anything goes wrong after that, the compile
// cache is switched off for this process, so that no cache without a key is used by accident.
// K7: nothing is loaded at the top on purpose. Built-in modules are taken with process.getBuiltinModule
// inside the function that needs them, which costs nothing; loading node:fs the usual way alone costs tens
// of milliseconds of CPU at every start.
//
// File names are bytes and need not be UTF-8. Inside this file a path under a tree is a string with one
// character per byte ("latin1"), so that names are compared, hashed and written as the bytes they are.

const STATE = Symbol.for("shared-boot.preload.v1");

function messageOf(error) {
  try {
    return String(error && error.message ? error.message : error);
  } catch {
    return "unknown error";
  }
}

// K9: `file` is `tree` itself or lies under it
function inside(path, file, tree) {
  const rel = path.relative(tree, file);
  return rel === "" || !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

// K2: every regular file of the trees as [tree index, relative path, full path], sorted by index, then by
// the bytes of the relative path. A link to a regular file counts, a broken link throws.
// K17: a link to a directory is followed, as Node follows it when it loads code. A directory whose real
// path was already entered in the walk of its tree is not entered again; so that this does not depend on
// the order in which the system lists a directory, the directories of one directory are entered in the
// order of their names, each with everything under it before the next. A tree is a real path (K9), so
// only a link costs a look-up of the real path.
function listFiles(fs, path, trees) {
  const out = [];
  trees.forEach((tree, j) => {
    const top = Buffer.from(tree, "utf8").toString("latin1");
    const st = fs.statSync(tree);
    if (st.isFile()) {
      out.push([j, Buffer.from(path.basename(tree), "utf8").toString("latin1"), top]);
      return;
    }
    if (!st.isDirectory()) throw new Error("not a file or directory: " + tree);
    const entered = new Set();
    const stack = [["", top, top]]; // relative path, path as walked, real path
    while (stack.length > 0) {
      const [prefix, dir, real] = stack.pop();
      if (entered.has(real)) continue;
      entered.add(real);
      const below = [];
      for (const item of fs.readdirSync(Buffer.from(dir, "latin1"), { withFileTypes: true, encoding: "buffer" })) {
        const name = item.name.toString("latin1");
        const rel = prefix === "" ? name : prefix + "/" + name;
        const full = dir + "/" + name;
        if (item.isSymbolicLink()) {
          const target = fs.statSync(Buffer.from(full, "latin1")); // throws for a broken link
          if (target.isFile()) out.push([j, rel, full]);
          else if (target.isDirectory()) below.push([rel, full, fs.realpathSync(Buffer.from(full, "latin1"), "buffer").toString("latin1")]);
        } else if (item.isDirectory()) {
          below.push([rel, full, real === "/" ? "/" + name : real + "/" + name]);
        } else if (item.isFile()) {
          out.push([j, rel, full]);
        }
      }
      below.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0)); // the last one pushed is entered first
      for (const one of below) stack.push(one);
    }
  });
  return out.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
}

// 64 bits of mixing in two 32-bit lanes; only used to name a directory, never to decide that two lists are equal
function shortName(text) {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ (c + i), 0x85ebca6b);
    b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

// K11: the directory cache_dir.py prints for the same root and trees. Files are read in pieces.
function contentDirectory(fs, root, files) {
  const crypto = process.getBuiltinModule("node:crypto");
  const whole = crypto.createHash("sha256");
  const piece = Buffer.allocUnsafe(65536);
  for (const [j, rel, full] of files) {
    const one = crypto.createHash("sha256");
    let size = 0;
    // O_NONBLOCK: a name that stopped being a regular file is refused, never waited for
    const fd = fs.openSync(Buffer.from(full, "latin1"), fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error("not a regular file: " + Buffer.from(rel, "latin1").toString("utf8"));
      for (;;) {
        const got = fs.readSync(fd, piece, 0, piece.length, null);
        if (got === 0) break;
        size += got;
        one.update(piece.subarray(0, got));
      }
    } finally {
      fs.closeSync(fd);
    }
    whole.update(Buffer.from(j + "\0" + rel + "\0" + size + "\0" + one.digest("hex") + "\n", "latin1"));
  }
  return root + "/k-" + whole.digest("hex").slice(0, 32);
}

// K10: true when `dir`/STAMP holds exactly the stamp; a candidate without a STAMP is taken first: the
// whole stamp or nothing, by rename. A candidate that cannot be used is passed over.
function holdsStamp(fs, path, dir, wanted) {
  const file = path.join(dir, "STAMP");
  let temporary = ""; // the temporary file, once this call has created it
  try {
    try {
      return wanted.equals(fs.readFileSync(file));
    } catch (error) {
      if (error.code !== "ENOENT") return false; // a STAMP that cannot be read does not hold the stamp
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = path.join(dir, ".STAMP." + process.pid + "." + Math.random().toString(16).slice(2) + ".tmp");
    const fd = fs.openSync(name, "wx", 0o600);
    temporary = name;
    try {
      fs.writeFileSync(fd, wanted);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(name, file);
    temporary = "";
    return wanted.equals(fs.readFileSync(file));
  } catch {
    if (temporary !== "") {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // the directory went away or cannot be changed: nothing is left to clean
      }
    }
    return false;
  }
}

// K10: the first of ROOT/s-<h>, ROOT/s-<h>-1 ... ROOT/s-<h>-7 whose STAMP holds exactly the stamp
function statDirectory(fs, path, root, trees, files) {
  let stamp = "shared-boot stamp 1\n";
  trees.forEach((tree, j) => {
    stamp += "tree\0" + j + "\0" + Buffer.from(tree, "utf8").toString("latin1") + "\n";
  });
  for (const [j, rel, full] of files) {
    const st = fs.statSync(Buffer.from(full, "latin1"), { bigint: true });
    stamp += j + "\0" + rel + "\0" + st.size + "\0" + st.mtimeNs + "\0" + st.ctimeNs + "\0" + st.ino + "\0" + st.dev + "\n";
  }
  const wanted = Buffer.from(stamp, "latin1");
  const name = "s-" + shortName(stamp);
  for (let n = 0; n < 8; n++) {
    const dir = path.join(root, n === 0 ? name : name + "-" + n);
    if (holdsStamp(fs, path, dir, wanted)) return dir;
  }
  throw new Error("no free directory for this state of the code under " + root);
}

function start() {
  // K8
  const root = process.env.SHARED_BOOT_CACHE_ROOT;
  if (!root) return { status: "off", reason: "SHARED_BOOT_CACHE_ROOT is not set" };
  const key = process.env.SHARED_BOOT_KEY === "content" ? "content" : "stat";
  // K9: up to here nothing is created and no variable is changed
  const program = process.argv[1];
  if (!program) return { status: "skipped", reason: "no program", key };
  let fs;
  let path;
  let trees;
  let unusable = ""; // the first tree that is not an absolute path or has no real path
  try {
    fs = process.getBuiltinModule("node:fs");
    path = process.getBuiltinModule("node:path");
    const real = fs.realpathSync(program);
    const named = process.env.SHARED_BOOT_TREES;
    trees = [];
    for (const tree of named ? named.split(":").filter((t) => t !== "") : [path.dirname(real)]) {
      try {
        if (!path.isAbsolute(tree)) throw new Error("not an absolute path");
        trees.push(fs.realpathSync(tree));
      } catch (error) {
        if (unusable === "") unusable = "tree " + tree + ": " + messageOf(error);
      }
    }
    if (!trees.some((tree) => inside(path, real, tree))) {
      return { status: "skipped", reason: "the program is not inside the trees", key };
    }
  } catch (error) {
    return { status: "skipped", reason: "the program has no real path: " + messageOf(error), key };
  }
  // K13: from here on a fault switches the compile cache off
  try {
    if (unusable !== "") throw new Error(unusable);
    const files = listFiles(fs, path, trees);
    const absoluteRoot = path.resolve(root);
    const directory = key === "content" ? contentDirectory(fs, absoluteRoot, files)
      : statDirectory(fs, path, absoluteRoot, trees, files);
    // K16: the directory will hold compiled code that this process runs. It is made here, and one that
    // was already there must be a directory of this user that neither group nor others can write.
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const made = fs.lstatSync(directory);
    if (!made.isDirectory()) throw new Error("the cache directory is not a directory: " + directory);
    if (typeof process.geteuid === "function" && made.uid !== process.geteuid()) {
      throw new Error("the cache directory belongs to another user: " + directory);
    }
    if ((made.mode & 0o022) !== 0) throw new Error("the cache directory can be written by group or others: " + directory);
    // K12
    const module = process.getBuiltinModule("node:module");
    const result = module.enableCompileCache(directory);
    const used = module.getCompileCacheDir();
    if (used === undefined || !inside(path, used, directory)) {
      throw new Error("the compile cache is " + (used === undefined ? "off" : "on in another directory, " + used) + ": " + (result.message ?? "status " + result.status));
    }
    return { status: "enabled", key, directory, files: files.length };
  } catch (error) {
    // no key, no cache: a later enableCompileCache() of the program must not turn an unkeyed one on
    process.env.NODE_DISABLE_COMPILE_CACHE = "1";
    return { status: "failed", key, reason: messageOf(error) };
  }
}

// K7, K14: it never throws; the outcome is left where the program can read it
try {
  globalThis[STATE] = start();
} catch {
  // nothing was decided: the process goes on as it would without this file
}
