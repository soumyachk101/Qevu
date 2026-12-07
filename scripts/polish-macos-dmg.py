#!/usr/bin/env python3
"""
Applies a deterministic macOS Finder DMG layout (.DS_Store with Bud1 + Alias v2)
so custom background artwork and icon positions render reliably on modern macOS.
"""
import argparse
import os
import plistlib
import shutil
import struct
import subprocess
import tempfile
import time


def build_alias_v2(volume_name: str, mounted_root: str, rel_posix: str) -> bytes:
    full_path = os.path.join(mounted_root, rel_posix)
    parent_path = os.path.dirname(full_path)
    filename = os.path.basename(full_path)
    parent_name = os.path.basename(parent_path)

    vol_stat = os.stat(mounted_root)
    parent_stat = os.stat(parent_path)
    file_stat = os.stat(full_path)

    vol_birthtime = int(getattr(vol_stat, "st_birthtime", vol_stat.st_mtime))
    file_birthtime = int(getattr(file_stat, "st_birthtime", file_stat.st_mtime))
    hfs_epoch = 2082844800
    vol_date = (vol_birthtime + hfs_epoch) & 0xFFFFFFFF
    file_date = (file_birthtime + HFS_EPOCH_VAL(hfs_epoch)) & 0xFFFFFFFF

    def pascal_fixed(s: str, max_len: int) -> bytes:
        b = s.encode("mac_roman", errors="replace")[:max_len]
        return bytes([len(b)]) + b + b"\x00" * (max_len - len(b))

    def tag(t: int, payload: bytes) -> bytes:
        pad = b"\x00" if (len(payload) % 2) else b""
        return struct.pack(">HH", t & 0xFFFF, len(payload)) + payload + pad

    def u16_count_str(s: str) -> bytes:
        return struct.pack(">H", len(s)) + s.encode("utf-16-be")

    extras = bytearray()
    extras += tag(0, parent_name.encode("mac_roman", errors="replace"))
    extras += tag(1, struct.pack(">I", parent_stat.st_ino & 0xFFFFFFFF))
    carbon_path = volume_name + ":" + rel_posix.replace("/", ":")
    extras += tag(2, carbon_path.encode("mac_roman", errors="replace"))
    extras += tag(14, u16_count_str(filename))
    extras += tag(15, u16_count_str(volume_name))
    extras += tag(18, ("/" + rel_posix).encode("utf-8"))
    extras += tag(19, mounted_root.encode("utf-8"))
    extras += struct.pack(">HH", 0xFFFF, 0)

    total_size = 150 + len(extras)
    header = struct.pack(
        ">IHHH28sI2sHI64sII4s4shhI2s10s",
        0,
        total_size,
        2,
        0,
        pascal_fixed(volume_name, 27),
        vol_date,
        b"H+",
        5,
        parent_stat.st_ino & 0xFFFFFFFF,
        pascal_fixed(filename, 63),
        file_stat.st_ino & 0xFFFFFFFF,
        file_date,
        b"\x00\x00\x00\x00",
        b"\x00\x00\x00\x00",
        -1,
        -1,
        0x00000D02,
        b"\x00\x00",
        b"\x00" * 10,
    )
    return header + bytes(extras)


def HFS_EPOCH_VAL(val: int) -> int:
    return val


def write_ds_store(path: str, records: list[tuple[str, str, str, bytes]]) -> None:
    sorted_recs = sorted(records, key=lambda r: (r[0].lower(), r[1]))
    leaf = bytearray()
    leaf += struct.pack(">II", 0, len(sorted_recs))
    for fname, prop, dtype, val in sorted_recs:
        leaf += struct.pack(">I", len(fname))
        leaf += fname.encode("utf-16-be")
        leaf += prop.encode("ascii")
        leaf += dtype.encode("ascii")
        if dtype == "blob":
            leaf += struct.pack(">I", len(val)) + val
        elif dtype == "long":
            leaf += val
        else:
            raise ValueError(f"Unsupported .DS_Store type: {dtype}")

    dsdb = struct.pack(">IIIII", 2, 0, len(sorted_recs), 1, 0x1000)

    def next_pow2_bits(n: int) -> tuple[int, int]:
        b = max(5, (max(1, n) - 1).bit_length())
        return (1 << b), b

    leaf_size, leaf_bits = next_pow2_bits(len(leaf))
    _, dsdb_bits = next_pow2_bits(len(dsdb))

    b0_off, b0_bits = 0x2000, 11
    b1_off, b1_bits = 0x1000, dsdb_bits
    b2_off, b2_bits = 0x4000, leaf_bits

    def encode_addr(off: int, bits: int) -> int:
        return (off & ~0x1F) | (bits & 0x1F)

    dir_buf = bytearray()
    dir_buf += struct.pack(">II", 3, 0)
    dir_buf += struct.pack(
        ">III",
        encode_addr(b0_off, b0_bits),
        encode_addr(b1_off, b1_bits),
        encode_addr(b2_off, b2_bits),
    )
    dir_buf += b"\x00" * (4 * (256 - 3))
    dir_buf += struct.pack(">I", 1)
    dir_buf += struct.pack(">B", 4) + b"DSDB" + struct.pack(">I", 1)
    for _ in range(32):
        dir_buf += struct.pack(">I", 0)

    total_size = 4 + b2_off + leaf_size
    file_buf = bytearray(total_size)
    file_buf[0:4] = b"\x00\x00\x00\x01"
    struct.pack_into(">4sIII", file_buf, 4, b"Bud1", b0_off, 1 << b0_bits, b0_off)
    file_buf[4 + b0_off : 4 + b0_off + len(dir_buf)] = dir_buf
    file_buf[4 + b1_off : 4 + b1_off + len(dsdb)] = dsdb
    file_buf[4 + b2_off : 4 + b2_off + len(leaf)] = leaf

    with open(path, "wb") as f:
        f.write(file_buf)


def build_styled_dmg(app_path: str, background_path: str, volume_icon: str, dmg_out: str) -> None:
    app_name = os.path.basename(app_path)
    vol_name = os.path.splitext(app_name)[0]
    with tempfile.TemporaryDirectory(prefix="qevu-dmg-") as tmp:
        src_dir = os.path.join(tmp, "src")
        bg_dir = os.path.join(src_dir, ".background")
        os.makedirs(bg_dir, exist_ok=True)
        shutil.copytree(app_path, os.path.join(src_dir, app_name), symlinks=True)
        os.symlink("/Applications", os.path.join(src_dir, "Applications"))
        shutil.copy2(background_path, os.path.join(bg_dir, "dmg-background.png"))
        if volume_icon and os.path.exists(volume_icon):
            vol_icns = os.path.join(src_dir, ".VolumeIcon.icns")
            shutil.copy2(volume_icon, vol_icns)
            if shutil.which("SetFile"):
                subprocess.run(["SetFile", "-c", "icnC", vol_icns], check=False)

        rw_dmg = os.path.join(tmp, "rw.dmg")
        subprocess.run(
            [
                "hdiutil",
                "create",
                "-volname",
                vol_name,
                "-srcfolder",
                src_dir,
                "-fs",
                "HFS+",
                "-fsargs",
                "-c c=64,a=16,e=16",
                "-format",
                "UDRW",
                "-size",
                "160m",
                rw_dmg,
            ],
            check=True,
        )

        # Mount at a dedicated unique /Volumes path so Finder doesn't collide
        attach = subprocess.run(
            ["hdiutil", "attach", "-readwrite", "-noverify", "-noautoopen", "-nobrowse", rw_dmg],
            check=True,
            capture_output=True,
            text=True,
        )
        dev_name = ""
        mount_dir = ""
        for line in attach.stdout.splitlines():
            parts = line.split("\t")
            if parts[0].strip().startswith("/dev/"):
                if not dev_name:
                    dev_name = parts[0].strip()
                if len(parts) >= 3 and parts[-1].strip().startswith("/Volumes/"):
                    mount_dir = parts[-1].strip()
        if not dev_name or not mount_dir:
            raise RuntimeError(f"Failed to parse hdiutil attach output:\n{attach.stdout}")

        try:
            if volume_icon and os.path.exists(volume_icon) and shutil.which("SetFile"):
                subprocess.run(["SetFile", "-a", "C", mount_dir], check=False)

            alias_bytes = build_alias_v2(vol_name, mount_dir, ".background/dmg-background.png")
            bwsp = plistlib.dumps(
                {
                    "ShowStatusBar": False,
                    "ShowPathbar": False,
                    "ShowToolbar": False,
                    "ShowTabView": False,
                    "ContainerShowSidebar": False,
                    "ShowSidebar": False,
                    "WindowBounds": "{{180, 260}, {660, 448}}",
                },
                fmt=plistlib.FMT_BINARY,
            )
            icvp = plistlib.dumps(
                {
                    "viewOptionsVersion": 1,
                    "backgroundType": 2,
                    "backgroundImageAlias": alias_bytes,
                    "backgroundColorRed": 0.043,
                    "backgroundColorGreen": 0.055,
                    "backgroundColorBlue": 0.094,
                    "gridSpacing": 100.0,
                    "gridOffsetX": 0.0,
                    "gridOffsetY": 0.0,
                    "textSize": 12.0,
                    "iconSize": 128.0,
                    "labelOnBottom": True,
                    "showIconPreview": True,
                    "showItemInfo": False,
                    "arrangeBy": "none",
                    "scrollPositionX": 0.0,
                    "scrollPositionY": 0.0,
                },
                fmt=plistlib.FMT_BINARY,
            )
            records = [
                (".", "bwsp", "blob", bwsp),
                (".", "icvp", "blob", icvp),
                (".", "vSrn", "long", struct.pack(">I", 1)),
                (app_name, "Iloc", "blob", struct.pack(">IIQ", 180, 200, 0)),
                ("Applications", "Iloc", "blob", struct.pack(">IIQ", 480, 200, 0)),
            ]
            write_ds_store(os.path.join(mount_dir, ".DS_Store"), records)
            subprocess.run(["bless", "--folder", mount_dir], check=False)
        finally:
            for attempt in range(4):
                res = subprocess.run(["hdiutil", "detach", dev_name], capture_output=True)
                if res.returncode == 0:
                    break
                time.sleep(1.5)

        os.makedirs(os.path.dirname(os.path.abspath(dmg_out)), exist_ok=True)
        if os.path.exists(dmg_out):
            os.remove(dmg_out)
        subprocess.run(
            [
                "hdiutil",
                "convert",
                rw_dmg,
                "-format",
                "UDZO",
                "-imagekey",
                "zlib-level=9",
                "-o",
                dmg_out,
            ],
            check=True,
        )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--app", required=True)
    parser.add_argument("--background", required=True)
    parser.add_argument("--icon", default="")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    build_styled_dmg(args.app, args.background, args.icon, args.out)


if __name__ == "__main__":
    main()
