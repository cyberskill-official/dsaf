/**
 * Shared filesystem, path-containment, and deterministic clock helpers (zero external dependencies).
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const ciFs = () => process.platform === "darwin" || process.platform === "win32";

/**
 * A path from the file system or git with "/" between its parts. Only Windows has "\\" as a separator: elsewhere it is an
 * ordinary character, and `dist\\page.html` is a file of its own. Text a person typed (a glob, a --scope) is not for this.
 */
export const slashPath = (p) => (sep === "\\" ? String(p).replace(/\\/g, "/") : String(p));

/** Canonicalize path with native realpath fallback across deepest existing ancestor. */
export function canonPathSimple(p) {
  const abs = resolve(String(p || "."));
  const real = realpathSync.native || realpathSync;
  try {
    return real(abs);
  } catch {
    let cur = abs;
    const tail = [];
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(basename(cur));
      cur = parent;
      try {
        return join(real(cur), ...tail);
      } catch {
        // Keep walking up until the deepest existing ancestor resolves.
      }
    }
  }
}

/** Case-safe path containment check (returns true when candReal === rootReal or is nested inside rootReal). */
export function isWithinDirCaseSafe(rootReal, candReal, { allowEqual = true } = {}) {
  const ci = ciFs();
  const r = ci ? String(rootReal).toLowerCase() : String(rootReal);
  const c = ci ? String(candReal).toLowerCase() : String(candReal);
  const rel = relative(r, c);
  if (!rel) return allowEqual;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Create a symlink (using a Windows directory junction when `type === "dir"` on `win32`).
 * Returns `true` on success, or `false` when skipped due to `EPERM`/`EACCES` (or broken junction `ENOENT` on `win32`).
 */
export function trySymlink(target, linkPath, type = "file", allowBroken = false) {
  const linkType = process.platform === "win32" && type === "dir" ? "junction" : type;
  const linkTarget =
    process.platform === "win32" && linkType === "junction" && typeof target === "string"
      ? resolve(dirname(linkPath), target)
      : target;
  try {
    symlinkSync(linkTarget, linkPath, linkType);
    return true;
  } catch (err) {
    if (
      err?.code === "EPERM" ||
      err?.code === "EACCES" ||
      (allowBroken && process.platform === "win32" && err?.code === "ENOENT")
    ) {
      return false;
    }
    throw err;
  }
}

/**
 * Deterministic UTC date or ISO timestamp: reads `SOURCE_DATE_EPOCH` only when it is a finite Unix timestamp
 * in valid JS Date range, otherwise falls back to `Date.now()`. Never throws `RangeError: Invalid time value`.
 */
export function deterministicNowDate(env = process.env) {
  const raw = env?.SOURCE_DATE_EPOCH;
  if (raw !== undefined && raw !== null) {
    const trimmed = String(raw).trim();
    if (trimmed !== "") {
      const sec = Number(trimmed);
      if (Number.isFinite(sec)) {
        const ms = sec * 1000;
        if (Number.isFinite(ms)) {
          const d = new Date(ms);
          if (!Number.isNaN(d.getTime())) return d;
        }
      }
    }
  }
  return new Date();
}

export function deterministicNowIso(env = process.env) {
  return deterministicNowDate(env).toISOString();
}

/**
 * Atomic, symlink- and hardlink-safe file write:
 * 1. Creates parent dirs if needed and pins `realParent = realpathSync(dirname(absPath))`.
 * 2. Runs optional `assertPathFn(dest)` against the pinned path to close parent-swap TOCTOU.
 * 3. Checks existing `dest` via `lstatSync`: refuses symlinks, directories, and hardlinks (`nlink > 1`).
 * 4. Writes to a CSPRNG sibling temp file with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, `fsyncSync`, `closeSync`,
 *    then re-checks `dest` and atomically `renameSync`s into place (preserving file mode when `mode === undefined`).
 *    Falls back to guarded in-place write ONLY on `EXDEV`/`EACCES`/`EPERM`/`EROFS` when `dest` already exists as a
 *    regular non-symlink file with `nlink === 1`.
 */
export function writeFileAtomicSafe(absPath, contentOrWriter, opts = {}) {
  const label = opts.label || "output";
  const rejectHardlink = opts.rejectHardlink !== false;
  const resolved = resolve(String(absPath || ""));
  // Check raw path before mkdirSync so a symlinked parent dir escaping the workspace cannot have dirs created outside it.
  if (typeof opts.assertPathFn === "function") {
    opts.assertPathFn(resolved);
  }
  const parentInput = dirname(resolved);
  mkdirSync(parentInput, { recursive: true });
  let realParent;
  try {
    realParent = (realpathSync.native || realpathSync)(parentInput);
  } catch {
    realParent = parentInput;
  }
  const dest = join(realParent, basename(resolved));
  if (typeof opts.assertPathFn === "function") {
    opts.assertPathFn(dest);
  }

  let existingMode = null;
  let existingNonSymlinkFile = false;
  let existingLst = null;
  try {
    existingLst = lstatSync(dest);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (existingLst) {
    if (existingLst.isSymbolicLink()) {
      throw new Error(`Refusing symlinked output path '${label}': ${dest}`);
    }
    if (!existingLst.isFile()) {
      throw new Error(`Output path '${label}' is not a regular file: ${dest}`);
    }
    if (rejectHardlink && existingLst.nlink > 1) {
      throw new Error(`Refusing hardlinked output path '${label}': ${dest}`);
    }
    existingMode = existingLst.mode & 0o777;
    existingNonSymlinkFile = true;
  }

  const writeAll = (fd) => {
    if (typeof contentOrWriter === "function") {
      contentOrWriter(fd);
      return;
    }
    const buf =
      typeof contentOrWriter === "string"
        ? Buffer.from(contentOrWriter, opts.encoding || "utf8")
        : Buffer.isBuffer(contentOrWriter)
        ? contentOrWriter
        : Buffer.from(contentOrWriter);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  };

  const targetMode = opts.mode !== undefined ? opts.mode : existingMode ?? 0o666;
  const tmpName = `.${basename(dest)}.dsaf-${process.pid}-${randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = join(realParent, tmpName);
  const createFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
  let tmpFd = null;
  try {
    tmpFd = openSync(tmpPath, createFlags, targetMode);
    if (opts.mode !== undefined || existingMode !== null) {
      try {
        fchmodSync(tmpFd, targetMode);
      } catch {}
    }
    writeAll(tmpFd);
    try {
      fsyncSync(tmpFd);
    } catch {}
    closeSync(tmpFd);
    tmpFd = null;

    // Re-check right before rename so a concurrent replacement with a symlink/hardlink is rejected.
    let preRenameLst = null;
    try {
      preRenameLst = lstatSync(dest);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (preRenameLst) {
      if (preRenameLst.isSymbolicLink()) {
        throw new Error(`Refusing symlinked output path '${label}': ${dest}`);
      }
      if (!preRenameLst.isFile()) {
        throw new Error(`Output path '${label}' is not a regular file: ${dest}`);
      }
      if (rejectHardlink && preRenameLst.nlink > 1) {
        throw new Error(`Refusing hardlinked output path '${label}': ${dest}`);
      }
    }
    renameSync(tmpPath, dest);
    return dest;
  } catch (err) {
    if (tmpFd !== null) {
      try {
        closeSync(tmpFd);
      } catch {}
      tmpFd = null;
    }
    try {
      unlinkSync(tmpPath);
    } catch {}
    if (existingNonSymlinkFile && (err?.code === "EXDEV" || err?.code === "EACCES" || err?.code === "EPERM" || err?.code === "EROFS")) {
      const fallbackFlags = fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW || 0);
      let fd;
      try {
        fd = openSync(dest, fallbackFlags);
      } catch (openErr) {
        if (openErr?.code === "ELOOP") {
          throw new Error(`Refusing symlinked output path '${label}': ${dest}`);
        }
        throw openErr;
      }
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) {
          throw new Error(`Output path '${label}' is not a regular file: ${dest}`);
        }
        if (rejectHardlink && st.nlink > 1) {
          throw new Error(`Refusing hardlinked output path '${label}': ${dest}`);
        }
        ftruncateSync(fd, 0);
        writeAll(fd);
        try {
          fsyncSync(fd);
        } catch {}
        return dest;
      } finally {
        closeSync(fd);
      }
    }
    throw err;
  }
}

/**
 * Decode source bytes. UTF-8 (BOM stripped, rejecting NUL bytes) and UTF-16 LE/BE (by BOM, or by NUL pattern when BOM-less)
 * are decoded; other content with NUL bytes is binary and returns null.
 */
export function decodeSourceBytes(buf) {
  if (!buf) return null;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return b.indexOf(0, 3) !== -1 ? null : b.subarray(3).toString("utf8");
  }
  const decodeUtf16Be = (s) => Buffer.from(s).swap16().toString("utf16le");
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    return b.subarray(2, b.length - (b.length % 2)).toString("utf16le");
  }
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    return decodeUtf16Be(b.subarray(2, b.length - (b.length % 2)));
  }
  const head = b.subarray(0, 8192);
  if (!head.includes(0)) {
    return b.indexOf(0, head.length) !== -1 ? null : b.toString("utf8");
  }
  if (head.length < 4) return null;
  let evenNul = 0;
  let oddNul = 0;
  for (let i = 0; i < head.length; i++) if (head[i] === 0) i % 2 === 0 ? evenNul++ : oddNul++;
  const half = head.length / 2;
  if (oddNul >= 2 && oddNul > half * 0.6 && evenNul < half * 0.1) {
    return b.subarray(0, b.length - (b.length % 2)).toString("utf16le");
  }
  if (evenNul >= 2 && evenNul > half * 0.6 && oddNul < half * 0.1) {
    return decodeUtf16Be(b.subarray(0, b.length - (b.length % 2)));
  }
  return null;
}
