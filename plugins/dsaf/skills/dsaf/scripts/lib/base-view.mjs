/**
 * The checkout as it was at the merge base, for the second scan of `--changed-lines` (changed-lines.mjs): while
 * `withBaseView` runs a synchronous function, every `node:fs` read of the paths the diff touches answers with the
 * content they had there, and every other read goes to the disk. Nothing is written, so an interrupted run leaves
 * nothing behind, and what git does not track (node_modules, generated files) is there for the scan as it always is.
 *
 * It replaces the read functions of `node:fs` itself (syncBuiltinESMExports updates every importer) instead of giving the
 * scanners a file system to call: a scanner that read around such a wrapper would take the content of the pull request for
 * that of the base, and nobody would notice. Only synchronous code may run inside: worker threads have their own `fs`.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isWithinDirCaseSafe } from "./fs-safe.mjs";

const PATCHED = ["accessSync", "closeSync", "existsSync", "fstatSync", "lstatSync", "openSync", "readdirSync", "readFileSync", "readlinkSync", "readSync", "realpathSync", "statSync"];
const TYPE_BITS = { file: 0o100644, link: 0o120777, dir: 0o040755 };

/** File names as git lists them on macOS, where the disk can hold the decomposed form of what git calls `é`. */
export const gitName = (p) => (process.platform === "darwin" ? p.normalize("NFC") : p);

/** How names compare on the disk of the repository at `root`: without case when it finds `.git` as `.GIT` too. */
export function nameFold(root) {
  // ponytail: JavaScript's lower case, not the table of the file system; they differ for a few letters outside ASCII.
  return fs.existsSync(join(root, ".GIT")) ? (p) => gitName(p).toLowerCase() : gitName;
}

/**
 * Run `fn` in the view. `root`: the real path of the repository. `entries`: Map of repository paths ("/"-separated) to
 * what was there: { type: "file" | "link", size, read: () => Buffer } or null for nothing.
 */
export function withBaseView(root, entries, fn) {
  const disk = Object.fromEntries(PATCHED.map((k) => [k, fs[k]]));
  const native = disk.realpathSync.native || disk.realpathSync;
  const fold = nameFold(root);
  const keyOf = (full) => fold(relative(root, full).split(sep).join("/"));
  const inRoot = (full) => full !== root && isWithinDirCaseSafe(root, full);
  const touched = new Map(); // key -> { path, entry }; after a rename of the case alone, what was there wins
  const children = new Map(); // directory key -> { path, names: Map key -> name } of entries that existed in it
  for (const [path, entry] of entries) {
    if (entry || !touched.has(fold(path))) touched.set(fold(path), { path, entry });
    if (!entry) continue;
    for (let at = path; at !== ""; ) {
      const slash = at.lastIndexOf("/");
      const dir = slash === -1 ? "" : at.slice(0, slash);
      if (!children.has(fold(dir))) children.set(fold(dir), { path: dir, names: new Map() });
      children.get(fold(dir)).names.set(fold(at.slice(slash + 1)), at.slice(slash + 1));
      at = dir;
    }
  }
  const error = (code, call, p) => Object.assign(new Error(`${code}: ${call} '${p}'`), { code, syscall: call, path: String(p), errno: -2 });
  const statOf = (path, call) => {
    try {
      return disk[call](path);
    } catch {
      return null;
    }
  };

  // A place in the view: { full, onDisk, entry }. `full` is the real path, with the links of the view followed up to its
  // last part. `entry`: what the merge base had there, null for nothing, undefined when the diff does not touch the path.
  // `was`: the name it had, when the merge base says so: on a disk that ignores case, `name` can be spelled differently.
  const place = (parent, name) => {
    const asked = join(parent.full, name);
    const key = inRoot(asked) ? keyOf(asked) : null;
    const entry = touched.get(key)?.entry;
    const dir = entry ? undefined : children.get(key);
    const was = entry ? basename(touched.get(key).path) : dir && basename(dir.path);
    const isDir = Boolean(dir) && (entry === null || !parent.onDisk || !statOf(asked, "statSync")?.isDirectory());
    return { full: was ? join(parent.full, was) : asked, was, entry: isDir ? { type: "dir" } : entry, onDisk: parent.onDisk && entry === undefined && !isDir };
  };
  const trueName = (at) => (at.was ? at.full : join(dirname(at.full), basename(native(at.full)))); // its case and long name on disk
  const dirs = new Map();
  // The directory (or whatever is there) `path` leads to, all links followed.
  const follow = (path, depth = 0) => {
    const known = dirs.get(path);
    if (known) return known;
    if (depth > 60) throw error("ELOOP", "realpath", path);
    let at;
    if (dirname(path) === path) at = { full: path, entry: undefined, onDisk: true };
    else {
      const parent = follow(dirname(path), depth + 1);
      at = place(parent, basename(path));
      if (at.entry?.type === "link") at = follow(resolve(parent.full, at.entry.read().toString("utf8")), depth + 1);
      else if (at.onDisk) {
        const st = statOf(at.full, "lstatSync");
        if (st?.isSymbolicLink()) at = follow(resolve(parent.full, disk.readlinkSync(at.full)), depth + 1);
        else if (st?.isDirectory()) at = { ...at, full: trueName(at) };
      }
    }
    dirs.set(path, at);
    return at;
  };
  // A path without following its last part, as lstat sees it. A directory is the same either way, and remembered.
  const locate = (p, followLast) => {
    const path = resolve(p instanceof URL ? fileURLToPath(p) : String(p));
    if (followLast || dirname(path) === path) return follow(path);
    return place(follow(dirname(path)), basename(path));
  };
  /** Calls `call` on the disk when the diff does not touch the place, else returns `answer(entry)`. */
  const on = (call, p, args, followLast, answer) => {
    if (typeof p === "number") return disk[call](p, ...args);
    const at = locate(p, followLast);
    if (at.onDisk) return disk[call](at.full, ...args);
    if (!at.entry) throw error("ENOENT", call, p);
    return answer(at.entry, at);
  };
  let ino = 0;
  const inodes = new Map();
  const stats = (entry, at) => {
    if (!inodes.has(at.full)) inodes.set(at.full, ++ino);
    const time = new Date(0);
    return Object.assign(Object.create(fs.Stats.prototype), {
      dev: -1, ino: inodes.get(at.full), mode: TYPE_BITS[entry.type], nlink: 1, uid: 0, gid: 0, rdev: 0, blksize: 4096, blocks: 0,
      size: entry.size ?? 0,
      atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0, atime: time, mtime: time, ctime: time, birthtime: time,
    });
  };
  const quiet = (opts, get) => {
    try {
      return get();
    } catch (err) {
      if (opts?.throwIfNoEntry === false && err?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  const bytesOf = (entry, p) => {
    if (entry.type === "dir") throw error("EISDIR", "read", p);
    return entry.read();
  };
  const open = new Map(); // descriptors of the view: number -> { entry, at, pos }
  const direntOf = (dir, name) => {
    const { entry, full } = place(dir, name);
    const is = (type) => () => (entry?.type ?? "dir") === type; // without an entry: a directory that is still on the disk
    const no = () => false;
    return { name, parentPath: dirname(full), path: dirname(full), isFile: is("file"), isDirectory: is("dir"), isSymbolicLink: is("link"), isFIFO: no, isSocket: no, isBlockDevice: no, isCharacterDevice: no };
  };

  Object.assign(fs, {
    existsSync: (p) => {
      try {
        const at = locate(p, true);
        return at.onDisk ? disk.existsSync(at.full) : Boolean(at.entry);
      } catch {
        return false;
      }
    },
    accessSync: (p, ...args) => on("accessSync", p, args, true, () => undefined),
    lstatSync: (p, opts) => quiet(opts, () => on("lstatSync", p, [opts], false, stats)),
    statSync: (p, opts) => quiet(opts, () => on("statSync", p, [opts], true, stats)),
    fstatSync: (fd, ...args) => (open.has(fd) ? stats(open.get(fd).entry, open.get(fd).at) : disk.fstatSync(fd, ...args)),
    readlinkSync: (p, ...args) =>
      on("readlinkSync", p, args, false, (entry) => {
        if (entry.type !== "link") throw error("EINVAL", "readlink", p);
        return entry.read().toString("utf8");
      }),
    realpathSync: Object.assign(
      (p, ...args) => on("realpathSync", p, args, true, (_, at) => at.full),
      { native: (p) => { const at = locate(p, true); if (at.onDisk) return trueName(at); if (!at.entry) throw error("ENOENT", "realpath", p); return at.full; } }
    ),
    readFileSync: (p, opts) => {
      const encoding = typeof opts === "string" ? opts : opts?.encoding;
      const text = (buf) => (encoding ? buf.toString(encoding) : Buffer.from(buf));
      if (open.has(p)) return text(open.get(p).entry.read());
      return on("readFileSync", p, [opts], true, (entry) => text(bytesOf(entry, p)));
    },
    openSync: (p, flags = "r", ...args) => {
      const write = typeof flags === "string" ? flags !== "r" && flags !== "rs" : (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0;
      if (write) throw error("EROFS", "open", p); // the scan of the merge base has nothing to write
      return on("openSync", p, [flags, ...args], !(typeof flags === "number" && fs.constants.O_NOFOLLOW && flags & fs.constants.O_NOFOLLOW), (entry, at) => {
        if (entry.type !== "file") throw error(entry.type === "dir" ? "EISDIR" : "ELOOP", "open", p);
        const fd = 2 ** 30 + open.size;
        open.set(fd, { entry, at, pos: 0 });
        return fd;
      });
    },
    readSync: (fd, buf, ...args) => {
      const file = open.get(fd);
      if (!file) return disk.readSync(fd, buf, ...args);
      const [offset = 0, length = buf.byteLength - offset, position = null] = typeof args[0] === "object" && args[0] ? [args[0].offset, args[0].length, args[0].position] : args;
      const from = typeof position === "number" && position >= 0 ? position : file.pos;
      const part = file.entry.read().subarray(from, from + length);
      new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).set(part, offset);
      if (position === null || position < 0) file.pos += part.length;
      return part.length;
    },
    closeSync: (fd) => (open.has(fd) ? void (open.get(fd).pos = 0) : disk.closeSync(fd)), // numbers are not used again
    readdirSync: (p, opts) => {
      const at = locate(p, true);
      if (!at.onDisk && at.entry?.type !== "dir") throw error(at.entry ? "ENOTDIR" : "ENOENT", "scandir", p);
      const typed = Boolean(typeof opts === "object" && opts?.withFileTypes);
      const nameOf = (e) => (typed ? e.name : e);
      const old = inRoot(at.full) || at.full === root ? children.get(at.full === root ? "" : keyOf(at.full))?.names : undefined;
      // Untouched names from the disk, the others, and those that had another case, from the merge base.
      const isKept = (name) => {
        const full = join(at.full, name);
        return !inRoot(full) || (!touched.has(keyOf(full)) && [undefined, gitName(name)].includes(old?.get(fold(name))));
      };
      const kept = at.onDisk ? disk.readdirSync(at.full, opts).filter((e) => isKept(nameOf(e))) : [];
      const have = new Set(kept.map((e) => fold(nameOf(e))));
      const added = [...(old || new Map())].filter(([key]) => !have.has(key)).map(([, name]) => name);
      return [...kept, ...added.map((n) => (typed ? direntOf(at, n) : n))];
    },
  });
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    Object.assign(fs, disk);
    syncBuiltinESMExports();
  }
}
