#!/usr/bin/env python3
"""写入 macOS DMG 的 .DS_Store：窗口、图标位置与背景图相对别名。"""

from __future__ import annotations

import os
import sys
from pathlib import Path


def main() -> int:
    if len(sys.argv) != 4:
        print("用法：writeMacDmgLayout.py <挂载点> <应用名.app> <背景图绝对路径>", file=sys.stderr)
        return 2

    mount_point = Path(sys.argv[1])
    app_name = sys.argv[2]
    background = Path(sys.argv[3])
    if not mount_point.is_dir():
        raise SystemExit(f"挂载点不存在：{mount_point}")
    if not background.is_file():
        raise SystemExit(f"背景图不存在：{background}")
    if not (mount_point / app_name).exists():
        raise SystemExit(f"应用不存在：{mount_point / app_name}")
    if not (mount_point / "Applications").exists():
        raise SystemExit(f"Applications 快捷方式不存在：{mount_point / 'Applications'}")

    try:
        from ds_store import DSStore
        from mac_alias import Alias
    except ImportError as error:
        raise SystemExit(
            "缺少 ds_store / mac_alias。请执行：python3 -m pip install ds_store mac_alias"
        ) from error

    # ACT: 背景放在卷根隐藏文件，与 dmgbuild 一致；文件夹内背景在压缩后别名易失效。
    target_background = mount_point / ".background.png"
    if background.resolve() != target_background.resolve():
        target_background.write_bytes(background.read_bytes())

    alias = Alias.for_file(str(target_background))
    bwsp = {
        "ShowStatusBar": False,
        "WindowBounds": "{{200, 120}, {640, 420}}",
        "ContainerShowSidebar": False,
        "PreviewPaneVisibility": False,
        "SidebarWidth": 0,
        "ShowTabView": False,
        "ShowToolbar": False,
        "ShowPathbar": False,
        "ShowSidebar": False,
    }
    icvp = {
        "viewOptionsVersion": 1,
        "backgroundType": 2,
        "backgroundColorRed": 0.96,
        "backgroundColorGreen": 0.96,
        "backgroundColorBlue": 0.97,
        "backgroundImageAlias": alias.to_bytes(),
        "gridOffsetX": 0.0,
        "gridOffsetY": 0.0,
        "gridSpacing": 100.0,
        "arrangeBy": "none",
        "showIconPreview": True,
        "showItemInfo": False,
        "labelOnBottom": True,
        "textSize": 13.0,
        "iconSize": 96.0,
        "scrollPositionX": 0.0,
        "scrollPositionY": 0.0,
    }

    store_path = mount_point / ".DS_Store"
    if store_path.exists():
        store_path.unlink()

    with DSStore.open(str(store_path), "w+") as store:
        store["."]["vSrn"] = ("long", 1)
        store["."]["bwsp"] = bwsp
        store["."]["icvp"] = icvp
        store["."]["icvl"] = (b"type", b"icnv")
        store[app_name]["Iloc"] = (160, 185)
        store["Applications"]["Iloc"] = (480, 185)

    # ACT: 写入别名后再隐藏背景文件，避免设置阶段因隐藏导致别名异常。
    os.system(f'/usr/bin/SetFile -a V "{target_background}"')
    print(f"已写入安装引导布局：{store_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
