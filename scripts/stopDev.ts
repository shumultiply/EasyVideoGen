// 一键清理 dev 残留进程：按监听端口找到 Server 与 Web 的进程，校验归属后从进程树根杀掉。
// ACT: Windows 上 Ctrl+C 经常杀不干净 bun --watch 的子进程树（Bun 上游 bug），端口被孤儿进程占住导致 EADDRINUSE，用本脚本兜底。
// mac/Linux 同样可用，但依赖外部命令：macOS 自带 lsof，Linux 用 lsof 或 iproute2 的 ss，两者都没有时明确报错而不是谎称没有残留。
import { resolve } from "node:path";

const isWindows = process.platform === "win32";
const repoRoot = resolve(import.meta.dirname, "..");
const serverPort = Number(process.env.EASYVIDEOGEN_SERVER_PORT || 3000);
// ACT: vite 未开 strictPort，5173 被占用时自动顺延，多个 dev 实例时 web 端口可能落在 5174+；
// 按顺延候选逐个扫描，杀前校验进程归属避免误伤。已知上限：只覆盖 4 个顺延端口，更远需手动清理。
const ports = [...new Set([serverPort, 5173, 5174, 5175, 5176, 5177])];
let probeMissing = false;

function uniquePids(pids: number[]) {
  return [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
}

// 端口持有者往往只是 bun --watch 的孙进程；向上找最顶层 bun 祖先，从树根杀起，避免 watch 父进程残留后再次拉起子进程。
async function findBunTreeRoot(pid: number): Promise<number> {
  // ACT: Windows 用一次 PowerShell 循环走到顶，不参与下面的逐层循环（原写法在首轮即 return，循环是死结构）。
  if (isWindows) {
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; while ($p) { $parent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p.ParentProcessId); if (-not $parent -or $parent.Name -ne 'bun.exe') { break }; $p = $parent }; $p.ProcessId`;
    const output = await Bun.$`powershell -NoProfile -Command ${script}`.nothrow().text();
    const parent = Number(output.trim());
    return parent > 0 ? parent : pid;
  }
  let current = pid;
  let lastBun = pid;
  for (let depth = 0; depth < 20; depth++) {
    const output = await Bun.$`ps -o ppid=,comm= -p ${String(current)}`.nothrow().text();
    // macOS 的 comm 是完整可执行路径，可能含空格（/Users/John Doe/.bun/bin/bun）；只按第一段空白切分，
    // 否则路径被截断，endsWith("bun") 判假，会停在孙进程上杀不干净整棵树。Linux 的 comm 只有进程名，同样适用。
    const trimmed = output.trim();
    const gap = trimmed.search(/\s/);
    const parent = Number(gap < 0 ? trimmed : trimmed.slice(0, gap));
    const comm = gap < 0 ? "" : trimmed.slice(gap + 1).trim();
    // ACT: 父进程可能已是 launchd（PID 1）或普通 shell；只能停在最后一个 bun，不能把非 bun 祖先当根。
    if (!comm.endsWith("bun")) return lastBun;
    lastBun = current;
    if (!parent || parent === 1) return current;
    current = parent;
  }
  return lastBun;
}

// ACT: kill 前校验进程归属，端口恰好被别的程序（如其他项目的 dev server）占用时不能连带误杀。
// 认定为本仓库进程：可执行名是 bun（dev 脚本全部由 bun 运行），或完整命令行包含仓库根路径。
// 已知上限：其他仓库的 bun 进程监听同一端口时会被误认，日志已打印进程名可供人工复核。
async function describeProcess(pid: number) {
  if (isWindows) {
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.Name + [char]31 + $p.CommandLine }`;
    const output = (await Bun.$`powershell -NoProfile -Command ${script}`.nothrow().text()).trim();
    const gap = output.indexOf("\u001f");
    const name = gap < 0 ? output : output.slice(0, gap);
    const commandLine = gap < 0 ? "" : output.slice(gap + 1);
    return { name, safe: name === "bun.exe" || commandLine.toLowerCase().includes(repoRoot.toLowerCase()) };
  }
  const name = (await Bun.$`ps -o comm= -p ${String(pid)}`.nothrow().text()).trim();
  const commandLine = (await Bun.$`ps -o command= -p ${String(pid)}`.nothrow().text()).trim();
  return { name, safe: name.endsWith("bun") || commandLine.includes(repoRoot) };
}

async function findListenerPids(port: number): Promise<number[]> {
  if (isWindows) {
    // ACT: 不加 -p tcp —— 该参数只列 IPv4，而 `vite --host` 同时监听 [::]，IPv6 监听会被漏杀。
    const output = await Bun.$`netstat -ano`.nothrow().text();
    const pids = output
      .split(/\r?\n/)
      .map(line => line.trim().split(/\s+/))
      .filter(fields => fields[0] === "TCP" && fields[1]?.endsWith(`:${port}`) && fields[3] === "LISTENING")
      .map(fields => Number(fields[4]));
    return uniquePids(pids);
  }
  // 命令不存在时 Bun.$ 抛 ENOENT，.nothrow() 只吞非零退出码（lsof 无匹配时正是退出码 1），所以必须用 try 区分
  // "工具不可用"和"端口没人占用"；否则精简 Ubuntu 镜像上会静默报告"没有残留进程"，用户以为清干净了。
  try {
    return uniquePids((await Bun.$`lsof -ti tcp:${port} -sTCP:LISTEN`.nothrow().text()).split(/\s+/).map(Number));
  } catch { /* lsof 不可用，改用 iproute2 的 ss */ }
  try {
    const output = await Bun.$`ss -lptnH ${`sport = :${port}`}`.nothrow().text();
    return uniquePids([...output.matchAll(/pid=(\d+)/g)].map(match => Number(match[1])));
  } catch {
    probeMissing = true;
    return [];
  }
}

let found = false;
for (const port of ports) {
  for (const pid of await findListenerPids(port)) {
    const rootPid = await findBunTreeRoot(pid);
    const target = await describeProcess(rootPid);
    if (!target.safe) {
      console.warn(`跳过端口 ${port} 的进程 (PID ${rootPid}${target.name ? `，${target.name}` : ""})：已退出或不是本仓库的 dev 进程，如需清理请人工确认`);
      continue;
    }
    if (isWindows) await Bun.$`taskkill /PID ${rootPid} /T /F`.nothrow();
    // 目标可能在查到 PID 之后自己退出；Windows 分支用 .nothrow() 吞掉，这里同样不能让它崩掉整个脚本。
    else try { process.kill(rootPid, "SIGKILL"); } catch { /* 进程已不存在 */ }
    console.log(`已清理端口 ${port} 的残留进程 (PID ${rootPid}，${target.name}${rootPid === pid ? "" : `，监听进程 ${pid}`})`);
    found = true;
  }
}
if (probeMissing) {
  console.error("无法检测端口占用：本机既没有 lsof 也没有 ss。请安装 lsof 或 iproute2（Ubuntu/Debian: apt install iproute2），");
  console.error(`或手动查出 PID 后结束进程：ss -lptnH 'sport = :${ports[0]}'`);
  process.exitCode = 1;
} else if (!found) console.log(`端口 ${ports.join("、")} 上没有残留进程`);
