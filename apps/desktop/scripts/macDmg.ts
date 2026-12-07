#!/usr/bin/env bun
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "@easyvideogen/file";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export default async function prepareMacDmg() {
  const directory = resolve(import.meta.dir, "../../../build/desktop/macTools");
  mkdirSync(directory, { recursive: true });
  const target = join(directory, "hdiutil");
  const result = await Bun.build({ entrypoints: [import.meta.filename], target: "bun", outdir: directory, naming: "hdiutil" });
  if (!result.success) throw new AggregateError(result.logs, "无法准备 macOS 安装引导。");
  chmodSync(target, 0o755);
  process.env.PATH = `${directory}:${process.env.PATH ?? ""}`;
}

async function run(command: string[], input?: string, timeoutMs?: number) {
  const child = Bun.spawn(command, {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "inherit",
    stderr: "inherit",
    timeout: timeoutMs ?? (command[0] === "/usr/bin/osascript" ? 120000 : 600000),
  });
  if (await child.exited !== 0) throw new Error(`macOS 安装镜像制作失败：${command[0]} ${command[1]}`);
}

async function ensureDmgLayoutPython() {
  const toolsDir = resolve(import.meta.dir, "../../../build/desktop/macTools");
  const venvPython = join(toolsDir, "venv/bin/python");
  mkdirSync(toolsDir, { recursive: true });
  if (!existsSync(venvPython)) {
    await run(["/usr/bin/python3", "-m", "venv", join(toolsDir, "venv")]);
  }
  const check = Bun.spawnSync([venvPython, "-c", "import ds_store, mac_alias"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if (check.exitCode !== 0) {
    await run([join(toolsDir, "venv/bin/pip"), "install", "--disable-pip-version-check", "-q", "ds_store", "mac_alias"]);
  }
  return venvPython;
}

function getDmgDevice(imagePath: string) {
  const info = Bun.spawnSync(["/usr/bin/hdiutil", "info", "-plist"], {
    stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 30000,
  });
  if (info.exitCode !== 0) throw new Error("无法读取已附加的 macOS 镜像。");
  // ACT: plist 含 NSData，不能整份转 JSON；系统 Foundation 只投影镜像路径与设备名，不引入解析依赖。
  const projection = Bun.spawnSync(["/usr/bin/osascript", "-l", "JavaScript", "-e", `
ObjC.import("Foundation");
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const plist = $.NSPropertyListSerialization.propertyListWithDataOptionsFormatError(data, 0, null, null);
if (plist.isNil() || !plist.isKindOfClass($.NSDictionary)) throw new Error("镜像属性列表无效");
const images = plist.objectForKey("images");
if (images.isNil() || !images.isKindOfClass($.NSArray)) throw new Error("镜像列表无效");
const result = [];
for (let index = 0; index < images.count; index++) {
  const image = images.objectAtIndex(index);
  if (image.isNil() || !image.isKindOfClass($.NSDictionary)) throw new Error("镜像记录无效");
  const path = image.objectForKey("image-path");
  const entities = image.objectForKey("system-entities");
  if (path.isNil() || entities.isNil() || !path.isKindOfClass($.NSString) || !entities.isKindOfClass($.NSArray)) throw new Error("镜像信息无效");
  const devices = [];
  for (let index = 0; index < entities.count; index++) {
    const entity = entities.objectAtIndex(index);
    if (entity.isNil() || !entity.isKindOfClass($.NSDictionary)) throw new Error("镜像设备记录无效");
    const device = entity.objectForKey("dev-entry");
    if (device.isNil() || !device.isKindOfClass($.NSString)) throw new Error("镜像设备信息无效");
    devices.push(ObjC.unwrap(device));
  }
  result.push({ imagePath: ObjC.unwrap(path), devices });
}
JSON.stringify(result);
`], { stdin: info.stdout, stdout: "pipe", stderr: "inherit", timeout: 30000 });
  if (projection.exitCode !== 0) throw new Error("无法解析已附加的 macOS 镜像。");
  const images = JSON.parse(projection.stdout.toString()) as { imagePath: string; devices: string[] }[];
  if (!Array.isArray(images) || images.some(image => typeof image?.imagePath !== "string"
    || !Array.isArray(image.devices) || image.devices.some(device => typeof device !== "string"))) {
    throw new Error("macOS 镜像信息格式无效。");
  }
  const canonicalPath = existsSync(imagePath) ? realpathSync(imagePath) : join(realpathSync(dirname(imagePath)), basename(imagePath));
  const matches = images.filter(image => image.imagePath === imagePath || image.imagePath === canonicalPath
    || (existsSync(image.imagePath) && realpathSync(image.imagePath) === canonicalPath));
  if (matches.length === 0) return;
  if (matches.length !== 1) throw new Error(`安装镜像对应多个附加记录，拒绝卸载：${imagePath}`);
  const devices = matches[0]!.devices.filter(device => /^\/dev\/disk\d+$/.test(device));
  if (devices.length !== 1) throw new Error(`无法确定安装镜像的唯一磁盘设备：${imagePath}`);
  return devices[0]!;
}

async function detachDmg(imagePath: string) {
  // ACT: 卷目录消失不代表镜像脱离；busy 或成功后仍附加时有限重试，间隔合计 10 秒，每次卸载最多 30 秒。
  for (let attempt = 1; attempt <= 5; attempt++) {
    const device = getDmgDevice(imagePath);
    if (!device) return;
    const child = Bun.spawn(["/usr/bin/hdiutil", "detach", device], {
      env: { ...process.env, LC_ALL: "C" }, stdin: "ignore", stdout: "inherit", stderr: "pipe", timeout: 30000,
    });
    const [exitCode, message] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    process.stderr.write(message);
    if (!getDmgDevice(imagePath)) return;
    if ((exitCode !== 0 && !message.includes("Resource busy")) || attempt === 5) {
      throw new Error(`macOS 安装镜像仍附加（退出码 ${exitCode}）：${imagePath}`);
    }
    console.warn(`安装镜像仍附加，${attempt} 秒后重试卸载（${attempt}/4）：${device}`);
    await Bun.sleep(attempt * 1000);
  }
}

async function createDmg(args: string[]) {
  const sourceIndex = args.indexOf("-srcfolder");
  if (args[0] !== "create" || sourceIndex < 0) {
    const child = Bun.spawn(["/usr/bin/hdiutil", ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    process.exit(await child.exited);
  }
  const source = args[sourceIndex + 1];
  const output = args.at(-1);
  const formatIndex = args.indexOf("-format");
  const volumeIndex = args.indexOf("-volname");
  const volumeName = args[volumeIndex + 1];
  if (!source || !output || formatIndex < 0 || volumeIndex < 0 || !volumeName || basename(volumeName) !== volumeName || [".", ".."].includes(volumeName)) {
    throw new Error("缺少或无效的 macOS 安装镜像参数。");
  }
  // ACT: Finder 背景别名在按卷名挂载时更稳定；无布局时用 UUID 挂载点隔离并行构建。
  const finderLayout = process.env.EASYVIDEOGEN_DMG_FINDER_LAYOUT === "1";
  const mountPath = join("/Volumes", finderLayout ? volumeName : `${volumeName}-${crypto.randomUUID()}`);
  if (existsSync(mountPath)) throw new Error(`请先推出同名安装镜像再打包：${mountPath}`);
  const apps = readdirSync(source).filter(name => name.endsWith(".app"));
  if (apps.length !== 1) throw new Error("macOS 安装镜像必须包含且仅包含一个应用。");
  const background = join(source, ".background");
  mkdirSync(background, { recursive: true });
  if (!existsSync(join(source, "Applications"))) throw new Error("macOS 安装镜像缺少 Applications 快捷方式。");

  // ACT: 使用 macOS 自带 AppKit 绘制文字和箭头，不引入图片或 DMG 构建依赖。
  // ACT: 固定 640×400 @72dpi PNG；设置背景时目录必须可见，点目录本身已对用户隐藏。
  const backgroundImage = join(background, "install.png");
  await run(["/usr/bin/osascript", "-l", "JavaScript", "-", backgroundImage], `
ObjC.import("AppKit");
function run(args) {
  const width = 640;
  const height = 400;
  const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, width, height, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
  );
  bitmap.size = $.NSMakeSize(width, height);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.currentContext = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap);
  $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.96, 0.96, 0.97, 1).set;
  $.NSRectFill($.NSMakeRect(0, 0, width, height));
  const brand = $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.55, 0.08, 0.12, 1);
  brand.set;
  $.NSRectFill($.NSMakeRect(0, height - 4, width, 4));
  function text(value, y, size, color, weight) {
    const style = $.NSMutableParagraphStyle.alloc.init;
    style.alignment = $.NSTextAlignmentCenter;
    const font = weight === "bold"
      ? $.NSFont.boldSystemFontOfSize(size)
      : $.NSFont.systemFontOfSize(size);
    $(value).drawInRectWithAttributes($.NSMakeRect(20, y, width - 40, size + 10), $({
      NSFont: font,
      NSColor: color,
      NSParagraphStyle: style
    }));
  }
  const dark = $.NSColor.colorWithCalibratedWhiteAlpha(0.12, 1);
  const muted = $.NSColor.colorWithCalibratedWhiteAlpha(0.42, 1);
  text("安装 EasyVideoGen", 332, 28, dark, "bold");
  text("将左侧应用拖到右侧 Applications", 298, 15, muted);
  // ACT: 在图标中间画实心箭头，避免依赖 emoji 字形在不同系统上的差异。
  const arrowY = 188;
  brand.set;
  const shaft = $.NSBezierPath.bezierPath;
  shaft.moveToPoint($.NSMakePoint(286, arrowY - 4));
  shaft.lineToPoint($.NSMakePoint(346, arrowY - 4));
  shaft.lineToPoint($.NSMakePoint(346, arrowY + 4));
  shaft.lineToPoint($.NSMakePoint(286, arrowY + 4));
  shaft.closePath;
  shaft.fill;
  const head = $.NSBezierPath.bezierPath;
  head.moveToPoint($.NSMakePoint(342, arrowY - 14));
  head.lineToPoint($.NSMakePoint(368, arrowY));
  head.lineToPoint($.NSMakePoint(342, arrowY + 14));
  head.closePath;
  head.fill;
  $.NSGraphicsContext.restoreGraphicsState;
  if (!bitmap.representationUsingTypeProperties($.NSPNGFileType, $({})).writeToFileAtomically(args[0], true)) {
    throw new Error("无法保存安装说明背景");
  }
}
`);

  const temporary = mkdtempSync(join(tmpdir(), "easyvideogenDmg"));
  const imagePath = join(temporary, "install.dmg");
  try {
    const createArgs = [...args];
    createArgs[formatIndex + 1] = "UDRW";
    createArgs[createArgs.length - 1] = imagePath;
    createArgs.splice(1, 0, "-fs", "HFS+");
    await run(["/usr/bin/hdiutil", ...createArgs]);
    // ACT: 美化布局挂到卷名路径，便于生成相对卷的背景别名；无布局时用 UUID 挂载点隔离。
    if (finderLayout) await run(["/usr/bin/hdiutil", "attach", imagePath, "-readwrite", "-nobrowse", "-noverify"]);
    else await run(["/usr/bin/hdiutil", "attach", imagePath, "-readwrite", "-nobrowse", "-mountpoint", mountPath]);
    // ACT: Finder AppleScript 背景别名在压缩后常失效；改用 ds_store + mac_alias 写入，不依赖图形会话。
    if (finderLayout) {
      const python = await ensureDmgLayoutPython();
      // ACT: 打包时本文件会被 bundle 到 build/desktop/macTools/hdiutil，脚本仍留在 apps/desktop/scripts。
      const layoutScript = [
        resolve(import.meta.dir, "writeMacDmgLayout.py"),
        resolve(import.meta.dir, "../../../apps/desktop/scripts/writeMacDmgLayout.py"),
      ].find((path) => existsSync(path));
      if (!layoutScript) throw new Error("找不到 writeMacDmgLayout.py。");
      const sourceBackground = join(source, ".background/install.png");
      await run([python, layoutScript, mountPath, apps[0]!, sourceBackground]);
      if (!existsSync(join(mountPath, ".DS_Store")) || !existsSync(join(mountPath, ".background.png"))) {
        throw new Error("安装引导布局写入失败。");
      }
    }
    await detachDmg(imagePath);
    await run(["/usr/bin/hdiutil", "convert", imagePath, "-format", args[formatIndex + 1]!, "-o", output, "-ov"]);
    console.log(finderLayout ? `已添加拖拽安装引导：${basename(output)}` : `已生成标准安装镜像：${basename(output)}`);
  } finally {
    try { await detachDmg(imagePath); }
    catch (error) { throw new Error(`安装镜像未能卸载，已保留临时目录：${temporary}`, { cause: error }); }
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (import.meta.main) await createDmg(process.argv.slice(2));
