import { mkdir, readFile, realpath, stat, writeAtomic } from "@easyvideogen/file";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { z } from "zod";
import conf from "@/utils/conf";
import { getRuntimePlatform } from "@/lib/platform";

// ACT: 登记是后台执行的任务授权来源。settings.stores["easyvideogen.projectList"] 只表达「用户最近打开过」，
// 不能当作授权；真正授权发生在首次创建工作台任务时经 resolveWorkspace，这里只记规范路径。

const entrySchema = z.strictObject({
  directory: z.string().min(1),
  registeredAt: z.string(),
  unavailable: z.boolean(),
  since: z.string().nullable(),
});
const registrySchema = z.strictObject({ projects: z.array(entrySchema) });

export type RegistryEntry = z.infer<typeof entrySchema>;

const registryPath = () => join(process.env.EASYVIDEOGEN_DATA_DIR ?? dirname(conf.path), "workbenchRegistry.json");

async function readRegistry() {
  const text = await readFile(registryPath(), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (text === undefined) return { projects: [] as RegistryEntry[] };
  const result = registrySchema.safeParse(JSON.parse(text));
  // ACT: 登记文件损坏时按空登记处理；授权来自项目数据本身，重建登记不给任何新目录额外权限。
  if (!result.success) {
    console.error("[workbench] workbenchRegistry.json 已损坏，按未登记处理");
    return { projects: [] as RegistryEntry[] };
  }
  return result.data;
}

// 登记的读改写串行，避免并发重试把同一目录写成两条。
let registryQueue = Promise.resolve();
function updateRegistry(update: (entries: RegistryEntry[]) => RegistryEntry[]) {
  const next = registryQueue.then(async () => {
    const { projects } = await readRegistry();
    const result = update(projects);
    await mkdir(dirname(registryPath()), { recursive: true });
    await writeAtomic(registryPath(), JSON.stringify({ projects: result }, null, 2));
    return result;
  });
  registryQueue = next.then(() => {}, () => {});
  return next;
}

/** 首次创建任务时登记规范路径 */
export function registerProject(directory: string) {
  return updateRegistry(entries => {
    const registeredAt = new Date().toISOString();
    return entries.some(entry => entry.directory === directory)
      ? entries.map(entry => entry.directory === directory ? { ...entry, unavailable: false, since: null } : entry)
      : [...entries, { directory, registeredAt, unavailable: false, since: null }];
  });
}

export function unregisterProject(directory: string) {
  return updateRegistry(entries => entries.filter(entry => entry.directory !== directory));
}

export async function isRegistered(directory: string) {
  return (await readRegistry()).projects.some(entry => entry.directory === directory);
}

export async function readRegistryEntries() {
  return (await readRegistry()).projects;
}

/**
 * 宿主边界校验：不依赖请求对象，复用与 resolveWorkspace 相同的边界口径。
 * 本机形态放宽到应用数据目录之外；服务器形态收敛到服务器工作区根。
 */
async function withinHostBoundary(directory: string) {
  const dataRoot = await realpath(dirname(conf.path)).catch(() => null);
  const inside = (root: string, target: string) => {
    const offset = relative(root, target);
    return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
  };
  const inWorkspaces = dataRoot ? inside(join(dataRoot, "workspaces"), directory) : false;
  if (dataRoot && inside(dataRoot, directory) && !inWorkspaces) return false;
  if (getRuntimePlatform().local) return true;
  if (inWorkspaces) return true;
  // ACT: 后台调度只认本机任意目录或服务器部署的工作区根，避免越权。
  return false;
}

/** 校验登记目录是否仍可用；状态变化时记 unavailable + since，返回是否可用 */
export async function verifyProject(directory: string) {
  const isDirectory = await stat(directory).then(stats => stats.isDirectory()).catch(() => false);
  const usable = isDirectory && await withinHostBoundary(directory);
  const current = (await readRegistry()).projects.find(entry => entry.directory === directory);
  // ACT: 只在状态真的变化时写盘；之前条件写反，健康项目会在每次空闲扫描中重复写登记文件。
  if (current && current.unavailable === usable) {
    if (usable) await updateRegistry(entries => entries.map(entry => entry.directory === directory ? { ...entry, unavailable: false, since: null } : entry));
    else await updateRegistry(entries => entries.map(entry => entry.directory === directory ? { ...entry, unavailable: true, since: entry.since ?? new Date().toISOString() } : entry));
  }
  return usable;
}

/** 启动恢复用：只返回仍符合当前宿主边界的已登记项目 */
export async function availableProjects() {
  const { projects } = await readRegistry();
  const usable: string[] = [];
  for (const entry of projects) {
    if (await verifyProject(entry.directory)) usable.push(entry.directory);
  }
  return usable;
}

/** 候选目录：只用于发现，不等于授权 */
export function candidateDirectories() {
  const stores = conf.get("settings", {}).stores as Record<string, unknown> | undefined;
  const list = stores?.["easyvideogen.projectList"] as { projectList?: { directory?: unknown }[]; project?: { directory?: unknown } } | undefined;
  const directories = [
    ...(Array.isArray(list?.projectList) ? list.projectList.map(item => item?.directory) : []),
    list?.project?.directory,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  return [...new Set(directories)];
}