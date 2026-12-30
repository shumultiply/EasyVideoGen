import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type CapabilityCatalogEntry = {
  name: string;
  repo?: string;
  license: string;
  disposition: string;
  path?: string;
  commit?: string;
  note?: string;
};

export type CapabilityCatalog = {
  version: number;
  updatedAt: string;
  policy: Record<string, string>;
  entries: CapabilityCatalogEntry[];
};

const repoRoot = new URL("../../../", import.meta.url).pathname;

/** 读取仓库第三方目录事实；事实卡从同一来源取许可、处置与版本，不另写一份硬编码副本。 */
export async function readCapabilityCatalog(): Promise<CapabilityCatalog> {
  return JSON.parse(await readFile(join(repoRoot, "integrations/thirdParty/catalog.json"), "utf8")) as CapabilityCatalog;
}

/** 按条目名或仓库名匹配目录条目；提示词大小写不敏感。 */
export function findCapabilityCatalogEntry(catalog: CapabilityCatalog, hints: readonly string[]): CapabilityCatalogEntry | undefined {
  const normalized = hints.map(hint => hint.trim().toLowerCase()).filter(Boolean);
  for (const hint of normalized) {
    const exact = catalog.entries.find(entry => entry.name.toLowerCase() === hint);
    if (exact) return exact;
  }
  for (const hint of normalized) {
    const partial = catalog.entries.find(entry => {
      const name = entry.name.toLowerCase();
      const repo = (entry.repo ?? "").toLowerCase();
      return name.includes(hint) || hint.includes(name) || (repo.length > 0 && (repo.includes(hint) || hint.includes(repo)));
    });
    if (partial) return partial;
  }
  return undefined;
}

/** 目录没有登记时保留明确标记，不用空字符串冒充事实。 */
export function catalogFactFields(entry: CapabilityCatalogEntry | undefined, catalog: CapabilityCatalog) {
  return {
    license: entry?.license ?? "未在 catalog 登记",
    disposition: entry?.disposition ?? "notInCatalog",
    catalogVersion: catalog.version,
  };
}
