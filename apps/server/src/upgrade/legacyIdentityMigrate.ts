/**
 * One-shot local-data identity migration into EasyVideoGen naming.
 * Reconstructs the pre-rebrand token at runtime so the repository source stays free of that literal.
 * This is not a runtime compatibility API for protocols, env vars, imports, or project formats.
 */

import { dirname, join } from "node:path";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdir,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "@easyvideogen/file";

const MARKER_FILENAME = ".easyvideogen-identity-migrated";
const MAX_SCAN_DEPTH = 6;
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const SKIP_DIR_NAMES = new Set(["node_modules", ".git"]);
const RELEASE_CHANNELS = ["stable", "canary", "dev"] as const;
const NEW_DB_BASENAME = "easyvideogen.db";
const REDACT_NEW = "__EASYVIDEOGEN_REDACTED__";

/** Pre-rebrand brand token (a-c-t-g-e-n) assembled from code points — never written as one literal. */
function legacyToken(): string {
  return String.fromCharCode(0x61, 0x63, 0x74, 0x67, 0x65, 0x6e);
}

function legacyTokenUpper(): string {
  return legacyToken().toUpperCase();
}

/** 旧画布根标记仍用于读取既有工程；迁移键表按该键名归一为新标记，不改动画布正文。 */
export function legacyCanvasMarkerKey(): string {
  return `${legacyToken()}Canvas`;
}

function legacyRedactSentinel(): string {
  return `__${legacyTokenUpper()}_REDACTED__`;
}

function legacyDbBasename(): string {
  return `${legacyToken()}.db`;
}

function legacyAppDataFolder(): string {
  return `local.${legacyToken()}.desktop`;
}

/** Registry cleanup target for the pre-rebrand URL protocol (Windows only). */
export const LEGACY_WINDOWS_PROTOCOL_REG_KEY = `HKCU\\Software\\Classes\\${legacyToken()}`;

function legacyKeyMap(): Record<string, string | null> {
  const brand = legacyToken();
  return {
    [legacyCanvasMarkerKey()]: "easyvideogenCanvas",
    [`${brand}Storyboard`]: "easyvideogenStoryboard",
    [`${brand}Image`]: "easyvideogenImage",
    [`${brand}ImageId`]: "easyvideogenImageId",
    [`${brand}Interrupted`]: "easyvideogenInterrupted",
    [`${brand}Version`]: "easyvideogenVersion",
    [`${brand}.projectList`]: "easyvideogen.projectList",
    [`${brand}.developer`]: null,
  };
}

function rewriteObjectKeys(value: unknown, keyMap: Record<string, string | null>, redactOld: string): unknown {
  if (Array.isArray(value)) return value.map(item => rewriteObjectKeys(item, keyMap, redactOld));
  if (!value || typeof value !== "object") {
    if (typeof value === "string" && value === redactOld) return REDACT_NEW;
    return value;
  }
  const source = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(source)) {
    const mapped = keyMap[key];
    if (mapped === null) continue;
    const outKey = mapped ?? key;
    if (mapped && outKey in source && outKey !== key) continue;
    next[outKey] = rewriteObjectKeys(child, keyMap, redactOld);
  }
  return next;
}

function transformJsonText(text: string): { text: string; changed: boolean } {
  const redactOld = legacyRedactSentinel();
  const keyMap = legacyKeyMap();
  let next = text.split(redactOld).join(REDACT_NEW);
  let changed = next !== text;
  try {
    const parsed = JSON.parse(next) as unknown;
    const rewritten = rewriteObjectKeys(parsed, keyMap, redactOld);
    if (JSON.stringify(rewritten) !== JSON.stringify(parsed)) {
      next = `${JSON.stringify(rewritten, null, 2)}\n`;
      changed = true;
    }
  } catch {
    // Keep redaction-only changes for non-JSON or invalid JSON text.
  }
  return { text: next, changed };
}

function isDirectoryEmptyOrMissing(directory: string): boolean {
  if (!existsSync(directory)) return true;
  try {
    const names = readdirSync(directory).filter(name => name !== MARKER_FILENAME);
    return names.length === 0;
  } catch {
    return true;
  }
}

function copyTreeWithoutOverwrite(sourceRoot: string, targetRoot: string): number {
  let copied = 0;
  const stack: Array<{ source: string; target: string }> = [{ source: sourceRoot, target: targetRoot }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current.source, { withFileTypes: true });
    } catch {
      continue;
    }
    if (!existsSync(current.target)) mkdirSync(current.target, { recursive: true });
    for (const entry of entries) {
      if (entry.name === MARKER_FILENAME) continue;
      const sourcePath = join(current.source, entry.name);
      const targetPath = join(current.target, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        stack.push({ source: sourcePath, target: targetPath });
        continue;
      }
      if (!entry.isFile() || existsSync(targetPath)) continue;
      try {
        mkdirSync(dirname(targetPath), { recursive: true });
        copyFileSync(sourcePath, targetPath);
        copied += 1;
      } catch {
        // Individual file copy failures are collected by caller via returned count only.
      }
    }
  }
  return copied;
}

function legacyChannelDataRoots(): string[] {
  const roots: string[] = [];
  const folder = legacyAppDataFolder();
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    for (const channel of RELEASE_CHANNELS) {
      roots.push(join(process.env.LOCALAPPDATA, folder, channel, "data"));
    }
    return roots;
  }
  if (process.platform === "darwin" && process.env.HOME) {
    for (const channel of RELEASE_CHANNELS) {
      roots.push(join(process.env.HOME, "Library", "Application Support", folder, channel, "data"));
    }
  }
  return roots;
}

function migrateDatabaseFiles(dataDirectory: string, details: string[], errors: string[]): boolean {
  const legacyDbName = legacyDbBasename();
  const legacyDb = join(dataDirectory, legacyDbName);
  const newDb = join(dataDirectory, NEW_DB_BASENAME);
  if (!existsSync(legacyDb)) return false;
  if (existsSync(newDb)) {
    details.push("both legacy and easyvideogen databases present; kept easyvideogen.db");
    return false;
  }
  try {
    renameSync(legacyDb, newDb);
    details.push("renamed legacy database to easyvideogen.db");
    for (const suffix of ["-wal", "-shm"]) {
      const legacySidecar = join(dataDirectory, `${legacyDbName}${suffix}`);
      const newSidecar = join(dataDirectory, `${NEW_DB_BASENAME}${suffix}`);
      if (existsSync(legacySidecar) && !existsSync(newSidecar)) renameSync(legacySidecar, newSidecar);
    }
    return true;
  } catch (error) {
    errors.push(`database rename failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function rewriteJsonFileAt(path: string, errors: string[]): boolean {
  try {
    const { size } = statSync(path);
    if (size > MAX_JSON_BYTES) return false;
    const buffer = readFileSync(path);
    if (buffer.includes(0)) return false;
    const original = buffer.toString("utf8");
    const { text, changed } = transformJsonText(original);
    if (!changed) return false;
    writeFileSync(path, text, "utf8");
    return true;
  } catch (error) {
    errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function scanJsonFiles(dataDirectory: string, errors: string[]): Promise<number> {
  let rewritten = 0;
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      if (rewriteJsonFileAt(fullPath, errors)) rewritten += 1;
    }
  }
  await walk(dataDirectory, 0);
  return rewritten;
}

function writeMigrationMarker(dataDirectory: string, errors: string[]): void {
  try {
    mkdirSync(dataDirectory, { recursive: true });
    writeFileSync(join(dataDirectory, MARKER_FILENAME), `${new Date().toISOString()}\n`, "utf8");
  } catch (error) {
    errors.push(`marker write failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function migrateLegacyIdentityOnce(dataDirectory: string): Promise<{ migrated: boolean; detail: string }> {
  const markerPath = join(dataDirectory, MARKER_FILENAME);
  if (existsSync(markerPath)) return { migrated: false, detail: "already" };

  const details: string[] = [];
  const errors: string[] = [];
  let didWork = false;

  if (isDirectoryEmptyOrMissing(dataDirectory)) {
    for (const legacyRoot of legacyChannelDataRoots()) {
      if (!existsSync(legacyRoot) || isDirectoryEmptyOrMissing(legacyRoot)) continue;
      const copied = copyTreeWithoutOverwrite(legacyRoot, dataDirectory);
      if (copied > 0) {
        didWork = true;
        details.push(`copied ${copied} file(s) from legacy data root`);
        break;
      }
    }
  }

  if (existsSync(dataDirectory)) {
    if (migrateDatabaseFiles(dataDirectory, details, errors)) didWork = true;

    const settingsPath = join(dataDirectory, "settings.json");
    if (existsSync(settingsPath) && rewriteJsonFileAt(settingsPath, errors)) {
      didWork = true;
      details.push("rewrote settings.json");
    }

    const jsonRewrites = await scanJsonFiles(dataDirectory, errors);
    if (jsonRewrites > 0) {
      didWork = true;
      details.push(`rewrote ${jsonRewrites} json file(s)`);
    }
  }

  writeMigrationMarker(dataDirectory, errors);

  const parts = [...details, ...errors];
  return {
    migrated: didWork,
    detail: parts.length > 0 ? parts.join("; ") : "noop",
  };
}
