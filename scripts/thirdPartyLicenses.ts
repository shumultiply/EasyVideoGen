import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

// ACT: 汇总随产物分发的第三方组件许可，生成 THIRD_PARTY_NOTICES。
// 组件范围 = Server/ffmpeg/沙盒 bundle 的实际输入（metafile）+ Web/桌面/插件依赖闭包
// + build/server/node_modules 中实际复制的包；不包含纯开发依赖。
// 正文优先取包内自带的 LICENSE；上游未随包提供时，用 package.json 的 author 拼出版权行，
// 不退回到不含版权人的标准模板（那样的 MIT/BSD 声明并不成立）。
// LGPL 组件必须随二进制附全文，正文来自 licenses/LGPL-3.0.txt。
const projectDir = resolve(import.meta.dir, "..");
const lgplFile = resolve(projectDir, "licenses", "LGPL-3.0.txt");
const outputFile = "THIRD_PARTY_NOTICES.txt";
const licenseFilePattern = /^(licen[cs]e|copying|notice)(\.[a-z0-9]+)?$/i;

type Component = {
  name: string;
  version: string;
  license: string;
  repository: string;
  text: string;
  note: string;
  textId?: string;
};

const components = new Map<string, Component>();
const visitedDirectories = new Set<string>();
const unresolved = new Set<string>();

function dependencyNames(metadata: Record<string, unknown>): string[] {
  const result: string[] = [];
  for (const field of ["dependencies", "optionalDependencies"]) {
    const value = metadata[field];
    if (value && typeof value === "object") result.push(...Object.keys(value as Record<string, string>));
  }
  return result;
}

function licenseIdentifier(metadata: Record<string, unknown>): string {
  const value = metadata.license;
  if (typeof value === "string") return value;
  const legacy = metadata.licenses;
  if (Array.isArray(legacy) && typeof legacy[0] === "object" && legacy[0] && "type" in legacy[0]) {
    return String((legacy[0] as { type: unknown }).type);
  }
  return "UNKNOWN";
}

function repositoryUrl(metadata: Record<string, unknown>): string {
  const repository = metadata.repository;
  if (typeof repository === "string") return repository;
  if (repository && typeof repository === "object" && "url" in repository) return String((repository as { url: unknown }).url);
  if (typeof metadata.homepage === "string") return metadata.homepage;
  return "";
}

function resolvePackageJson(name: string, from: string): string | null {
  try {
    return realpathSync(Bun.resolveSync(`${name}/package.json`, from));
  } catch {
    // 部分包的 exports 不暴露 package.json，退化为从入口文件向上找。
  }
  try {
    let directory = dirname(realpathSync(Bun.resolveSync(name, from)));
    for (let depth = 0; depth < 12; depth += 1) {
      if (existsSync(join(directory, "package.json"))) return join(directory, "package.json");
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch {
    // 包未安装（例如其它平台的原生包），忽略。
  }
  return null;
}

function findLicenseText(directory: string): string {
  let entries: string[] = [];
  try {
    entries = readdirSync(directory);
  } catch {
    return "";
  }
  const files = entries
    .filter((entry) => licenseFilePattern.test(entry))
    .filter((entry) => {
      try {
        return statSync(join(directory, entry)).isFile();
      } catch {
        return false;
      }
    })
    .sort();
  // Apache-2.0 要求复制 NOTICE 中的署名，且部分包（如 es-toolkit）把 Lodash 的版权放在 NOTICE 里，
  // 因此 license/copying/notice 全部收录，不能只取第一个。
  const texts = files
    .map((file) => ({ file, text: readFileSync(join(directory, file), "utf8").trim() }))
    .filter((item) => item.text);
  if (texts.length === 1) return texts[0].text;
  return texts.map((item) => `---- ${item.file} ----\n\n${item.text}`).join("\n\n");
}

function copyrightHolder(metadata: Record<string, unknown>, name: string): string {
  const raw = metadata.author;
  const value = typeof raw === "string"
    ? raw
    : raw && typeof raw === "object" && "name" in raw
      ? String((raw as { name: unknown }).name)
      : "";
  const holder = value
    .replace(/<[^>]*>/g, "")
    .replace(/\((?:https?:\/\/|www\.)[^)]*\)/gi, "")
    .replace(/https?:\/\/\S+/gi, "")
    .trim()
    .replace(/[,;.\s]+$/, "");
  // 少数包的 author 只写了仓库地址（如 dockview-core），退化为项目名。
  return holder || `the ${name} authors`;
}

function addComponent(name: string, version: string, metadata: Record<string, unknown>, directory: string, from: string): void {
  const key = `${name}@${version}`;
  if (components.has(key)) return;
  const license = licenseIdentifier(metadata);
  const ownText = findLicenseText(directory);
  let text = ownText;
  let note = "";
  if (!ownText) {
    text = [
      `Copyright (c) ${copyrightHolder(metadata, name)}`,
      "",
      `${license} — 上游未随包提供 LICENSE 文件，以上版权人取自该包的 package.json。`,
    ].join("\n");
    note = "（正文由 package.json 的 author 拼出）";
  }
  if (/LGPL/i.test(license)) {
    const full = existsSync(lgplFile) ? readFileSync(lgplFile, "utf8").trim() : "";
    if (full) {
      // LGPL 要求随二进制附带全文；包内自带的说明（如 LAME 的 FAQ）作为补充保留。
      text = ownText && !ownText.includes("GNU LESSER GENERAL PUBLIC LICENSE")
        ? `${full}\n\n---- 该组件随包附带的说明 ----\n\n${ownText}`
        : full;
      note = "（LGPL 全文）";
    }
  }
  components.set(key, {
    name,
    version,
    license,
    repository: repositoryUrl(metadata),
    text,
    note,
  });
}

function collect(name: string, from: string, depth = 0): void {
  if (depth > 40) return;
  const packageJson = resolvePackageJson(name, from);
  if (!packageJson) {
    unresolved.add(name);
    return;
  }
  const directory = dirname(packageJson);
  if (visitedDirectories.has(directory)) return;
  visitedDirectories.add(directory);
  const metadata = JSON.parse(readFileSync(packageJson, "utf8")) as Record<string, unknown>;
  const isWorkspacePackage = !directory.includes(`${sep}node_modules${sep}`);
  for (const dependency of dependencyNames(metadata)) collect(dependency, directory, depth + 1);
  if (isWorkspacePackage) return;
  if (name.startsWith("@types/") || name === "typescript") return;
  addComponent(
    typeof metadata.name === "string" ? metadata.name : name,
    typeof metadata.version === "string" ? metadata.version : "0.0.0",
    metadata,
    directory,
    from,
  );
}

function collectFromMetafile(metafile: string, baseDirectory: string): number {
  if (!existsSync(metafile)) return 0;
  const payload = JSON.parse(readFileSync(metafile, "utf8")) as { inputs?: Record<string, unknown> };
  let added = 0;
  for (const input of Object.keys(payload.inputs ?? {})) {
    let directory = dirname(resolve(baseDirectory, input));
    let packageJson = "";
    for (let depth = 0; depth < 12; depth += 1) {
      if (existsSync(join(directory, "package.json"))) {
        packageJson = join(directory, "package.json");
        break;
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    if (!packageJson || !directory.includes(`${sep}node_modules${sep}`)) continue;
    const metadata = JSON.parse(readFileSync(packageJson, "utf8")) as Record<string, unknown>;
    if (typeof metadata.name !== "string" || typeof metadata.version !== "string") continue;
    const before = components.size;
    addComponent(metadata.name, metadata.version, metadata, directory, directory);
    if (components.size > before) added += 1;
  }
  return added;
}

function scanCopiedPackages(): void {
  const copiedRoot = resolve(projectDir, "build/server/node_modules");
  if (!existsSync(copiedRoot)) return;
  for (const entry of readdirSync(copiedRoot)) {
    const paths = entry.startsWith("@")
      ? readdirSync(join(copiedRoot, entry)).map((child) => `${entry}/${child}`)
      : [entry];
    for (const path of paths) {
      const packageJson = join(copiedRoot, path, "package.json");
      if (!existsSync(packageJson)) continue;
      const metadata = JSON.parse(readFileSync(packageJson, "utf8")) as Record<string, unknown>;
      if (typeof metadata.name !== "string" || typeof metadata.version !== "string") continue;
      addComponent(metadata.name, metadata.version, metadata, dirname(packageJson), copiedRoot);
    }
  }
}

// 1) Server / ffmpeg / 沙盒：以实际 bundle 输入为准，避免把未打包进产物的依赖算进来。
const serverAdded = collectFromMetafile(resolve(projectDir, "build/server/metafile.json"), resolve(projectDir, "apps/server"));
collectFromMetafile(resolve(projectDir, "build/server/metafile.ffmpeg.json"), projectDir);
collectFromMetafile(resolve(projectDir, "build/server/metafile.sandbox.json"), projectDir);

// 2) 插件与 Web/桌面：构建时无法取得 metafile 的部分，用 production 依赖闭包覆盖。
const closureRoots = [resolve(projectDir, "apps/web"), resolve(projectDir, "apps/desktop")];
for (const group of ["tools", "nodes", "ext"]) {
  const groupDirectory = resolve(projectDir, "packages", group);
  if (!existsSync(groupDirectory)) continue;
  for (const entry of readdirSync(groupDirectory)) {
    const manifest = join(groupDirectory, entry, "package.json");
    if (existsSync(manifest)) closureRoots.push(dirname(manifest));
  }
}
if (serverAdded === 0) closureRoots.push(resolve(projectDir, "apps/server"));
for (const root of closureRoots) {
  visitedDirectories.add(realpathSync(root));
  const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  for (const dependency of dependencyNames(metadata)) collect(dependency, root);
}

// 3) build/server/node_modules 中实际复制的包（原生模块、外部化的运行时依赖）。
scanCopiedPackages();

const sorted = [...components.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const textHashes = new Map<string, { id: string; text: string }>();
let nextId = 1;
for (const component of sorted) {
  if (!component.text) continue;
  const hash = createHash("sha256").update(component.text).digest("hex");
  if (!textHashes.has(hash)) textHashes.set(hash, { id: `A-${nextId++}`, text: component.text });
  component.textId = textHashes.get(hash)!.id;
}

const lines: string[] = [];
lines.push("第三方组件许可声明 / THIRD-PARTY NOTICES");
lines.push("=".repeat(80));
lines.push("");
lines.push("本产品包含以下第三方开源组件。各组件的版权归其作者所有，并按对应许可证授权使用。");
lines.push("若分发预编译产物，请保留本文件，并遵守各许可证（尤其是 LGPL）关于源码提供与可替换性的要求。");
lines.push("本文件由 scripts/thirdPartyLicenses.ts 根据实际构建输入自动生成，请勿手工编辑。");
lines.push("");
const lgplComponents = sorted.filter((component) => /LGPL/i.test(component.license));
if (lgplComponents.length > 0) {
  lines.push("⚠ 含 LGPL 组件（分发二进制时需同时提供对应源码与可替换方式）：");
  for (const component of lgplComponents) {
    lines.push(`  - ${component.name} ${component.version} (${component.license})${component.repository ? ` — ${component.repository}` : ""}`);
  }
  lines.push("");
}
lines.push(`组件总数: ${sorted.length}，许可正文去重后: ${textHashes.size} 份`);
lines.push("");
lines.push("-".repeat(80));
lines.push("组件清单");
lines.push("-".repeat(80));
for (const component of sorted) {
  lines.push("");
  lines.push(`${component.name} ${component.version}`);
  lines.push(`  License : ${component.license}`);
  if (component.repository) lines.push(`  Source  : ${component.repository}`);
  const id = component.textId ?? "无";
  lines.push(`  许可正文: ${id}${component.note ? ` ${component.note}` : ""}`);
}
lines.push("");
lines.push("=".repeat(80));
lines.push("附录 A：许可正文");
lines.push("=".repeat(80));
for (const { id, text } of textHashes.values()) {
  lines.push("");
  lines.push(`[${id}]`);
  lines.push("-".repeat(80));
  lines.push(text);
  lines.push("");
}

const body = lines.join("\n");
// desktop 的 electrobun copy 把 build/web 映射成 views/mainview，server 与 web 各自独立分发，故三处都写。
const targets = [
  resolve(projectDir, "build/licenses", outputFile),
  resolve(projectDir, "build/server/licenses", outputFile),
  resolve(projectDir, "build/web/licenses", outputFile),
];
for (const target of targets) {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}

console.log(`第三方组件: ${sorted.length} 个，许可正文: ${textHashes.size} 份（${(Buffer.byteLength(body) / 1024).toFixed(0)} KB）`);
if (lgplComponents.length > 0) console.log(`LGPL: ${lgplComponents.map((item) => `${item.name}@${item.version}`).join(", ")}`);
if (unresolved.size > 0) console.log(`未安装/未解析: ${unresolved.size} 个`);
console.log(`已写入: ${targets.map((target) => target.replace(`${projectDir}/`, "")).join(", ")}`);