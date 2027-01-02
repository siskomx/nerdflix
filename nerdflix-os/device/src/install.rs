//! Moves Nerdflix OS from the USB stick to the computer's own drive, with everything set up so far.

use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::Duration,
};

use serde_json::{Value, json};

use crate::run::{Result, read, run, run_with};

pub const STATE: &str = "/run/nerdflix-os/install.json";
const TARGET: &str = "/run/nerdflix-os/target";
const ESP: &str = "/run/nerdflix-os/esp";
const SMALLEST: u64 = 8_000_000_000;

/// The layout image.sh makes, in sectors of 512 bytes. The BIOS part keeps its place, because its own addresses are in it.
const LAYOUT: &str = "label: gpt\nfirst-lba: 34\n\
    1: start=2048, size=262144, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, name=EFI\n\
    2: start=264192, type=4F68BCE3-E8CD-4DB1-96E7-FBCAF984B709, name=nerdflix\n\
    3: start=34, size=2014, type=21686148-6449-6E6F-744E-656564454649, name=BIOS\n";

fn disks() -> Result<Value> {
    let text = run(
        "lsblk",
        &[
            "--json",
            "--bytes",
            "-o",
            "NAME,PATH,TYPE,TRAN,RM,RO,MODEL,SIZE,LOG-SEC,FSTYPE,MOUNTPOINTS",
        ],
    )?;
    serde_json::from_str(&text).map_err(|error| error.to_string())
}

/// The drive this system runs from, and the drives it could move to. Nothing when it does not run from a stick.
pub fn choices() -> Result<Value> {
    Ok(pick(&disks()?))
}

fn pick(list: &Value) -> Value {
    let all = list["blockdevices"].as_array().cloned().unwrap_or_default();
    let parts = |disk: &Value| disk["children"].as_array().cloned().unwrap_or_default();
    let holds_root = |disk: &Value| {
        parts(disk).iter().any(|part| {
            part["mountpoints"]
                .as_array()
                .is_some_and(|points| points.iter().any(|point| point == "/"))
        })
    };
    let outside = |disk: &Value| disk["rm"] == true || disk["tran"] == "usb";
    let Some(own) = all.iter().find(|disk| holds_root(disk)) else {
        return json!({});
    };
    if !outside(own) {
        return json!({});
    }
    let targets: Vec<Value> = all
        .iter()
        .filter(|disk| {
            disk["type"] == "disk"
                && !outside(disk)
                && !holds_root(disk)
                && disk["ro"] != true
                && disk["log-sec"] == 512
                && disk["size"].as_u64().is_some_and(|size| size >= SMALLEST)
                && !disk["name"]
                    .as_str()
                    .is_some_and(|name| name.starts_with("zram"))
        })
        .map(|disk| {
            let kinds: Vec<String> = parts(disk)
                .iter()
                .filter_map(|part| part["fstype"].as_str().map(str::to_owned))
                .collect();
            let holds = if kinds
                .iter()
                .any(|kind| kind == "ntfs" || kind == "BitLocker")
            {
                "Windows"
            } else if kinds.is_empty() {
                ""
            } else {
                "files"
            };
            json!({ "path": disk["path"], "size": disk["size"], "holds": holds,
                "name": disk["model"].as_str().map_or("Internal drive", str::trim) })
        })
        .collect();
    json!({ "stick": own["path"], "disks": targets })
}

/// /dev/sda has /dev/sda1, but /dev/nvme0n1 has /dev/nvme0n1p1.
fn part(disk: &str, number: u8) -> String {
    let gap = if disk.ends_with(|last: char| last.is_ascii_digit()) {
        "p"
    } else {
        ""
    };
    format!("{disk}{gap}{number}")
}

fn tell(step: &str, percent: u64) {
    let _ = fs::write(
        STATE,
        json!({ "step": step, "percent": percent }).to_string(),
    );
}

fn long(program: &str, args: &[&str]) -> Result<String> {
    run_with(program, args, "", Duration::from_secs(600))
}

fn used(path: &str) -> u64 {
    run("df", &["--output=used", "-B1", path])
        .ok()
        .and_then(|text| text.lines().nth(1)?.trim().parse().ok())
        .unwrap_or(0)
}

/// `wanted` came from the screen. It only counts when it is one of the drives found here.
pub fn install(wanted: &str) -> Result<()> {
    let choices = choices()?;
    let stick = choices["stick"]
        .as_str()
        .ok_or("This device does not run from a USB stick.")?;
    let found = choices["disks"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|disk| disk["path"] == wanted);
    if !found {
        return Err("That drive cannot be used.".into());
    }
    if let Some(size) = run("blockdev", &["--getsize64", wanted])
        .ok()
        .and_then(|text| text.trim().parse::<u64>().ok())
        && used("/") + 2_000_000_000 > size
    {
        return Err("That drive is too small for what is on the stick.".into());
    }
    let result = copy(stick, wanted);
    let _ = run("umount", &[TARGET]);
    let _ = run("umount", &[ESP]);
    let _ = run("systemctl", &["start", "nerdflix-server.service"]);
    if let Err(error) = &result {
        let _ = fs::write(STATE, json!({ "error": error }).to_string());
    } else {
        let _ = fs::write(
            STATE,
            json!({ "step": "Done", "percent": 100, "done": true }).to_string(),
        );
    }
    result
}

fn copy(stick: &str, disk: &str) -> Result<()> {
    let say = |error: std::io::Error| error.to_string();
    tell("Preparing the drive", 1);
    for old in run("lsblk", &["-nrpo", "NAME", disk])?.lines().skip(1) {
        let _ = run("swapoff", &[old]);
        let _ = run("umount", &["-A", old]);
        let _ = run("wipefs", &["-a", old]);
    }
    long("wipefs", &["-a", disk])?;
    run_with(
        "sfdisk",
        &["--wipe=always", "--wipe-partitions=always", disk],
        LAYOUT,
        Duration::from_secs(60),
    )?;
    let _ = run("udevadm", &["settle", "--timeout=15"]);
    let (efi, root) = (part(disk, 1), part(disk, 2));
    long("mkfs.vfat", &["-F", "32", "-n", "NERDFLIXEFI", &efi])?;
    // Another name than on the stick, or the two would be mixed up while the stick is still in.
    long("mkfs.ext4", &["-q", "-F", "-L", "nerdflix-disk", &root])?;
    let id = run("blkid", &["-o", "value", "-s", "UUID", &root])?
        .trim()
        .to_owned();

    for folder in [TARGET, ESP] {
        fs::create_dir_all(folder).map_err(say)?;
    }
    run("mount", &[&root, TARGET])?;
    tell("Copying Nerdflix OS", 3);
    sync_files(true)?;
    // Once more with the library closed, so that its database is whole.
    tell("Copying your settings", 92);
    run("systemctl", &["stop", "nerdflix-server.service"])?;
    sync_files(false)?;
    let _ = run("systemctl", &["start", "nerdflix-server.service"]);
    fs::write(
        format!("{TARGET}/etc/fstab"),
        format!("UUID={id} / ext4 noatime,commit=30,errors=remount-ro 0 1\n"),
    )
    .map_err(say)?;
    // The copy is a device of its own on the network.
    fs::write(format!("{TARGET}/etc/machine-id"), "").map_err(say)?;
    run("umount", &[TARGET])?;

    tell("Making it start", 96);
    run("mount", &["-o", "ro", &part(stick, 1), ESP])?;
    run("mount", &[&efi, TARGET])?;
    run("cp", &["-r", &format!("{ESP}/EFI"), TARGET])?;
    for file in ["EFI/debian/grub.cfg", "EFI/BOOT/grub.cfg"] {
        let path = format!("{TARGET}/{file}");
        let text = fs::read_to_string(&path).map_err(say)?;
        fs::write(&path, own_start(&text, &id)?).map_err(say)?;
    }
    run("umount", &[TARGET])?;
    run("umount", &[ESP])?;
    bios_start(stick, disk)?;
    firmware_entry(disk);
    long("sync", &[])?;
    Ok(())
}

/// The start-up file of the stick, pointed at the new drive.
fn own_start(text: &str, id: &str) -> Result<String> {
    let new = text
        .replace(
            "search --no-floppy --label nerdflix",
            &format!("search --no-floppy --fs-uuid {id}"),
        )
        .replace("root=LABEL=nerdflix", &format!("root=UUID={id}"));
    if new.matches(id).count() == 2 {
        Ok(new)
    } else {
        Err("the start-up file is not as expected".into())
    }
}

fn sync_files(first: bool) -> Result<()> {
    let total = used("/").max(1);
    let mut args = vec![
        "-aHAXx",
        "--delete",
        "--exclude=/var/cache/nerdflix/*",
        "--exclude=/var/cache/apt/archives/*.deb",
        "--exclude=/var/tmp/*",
        "--exclude=/tmp/*",
        "--exclude=Singleton*",
        "/",
    ];
    let to = format!("{TARGET}/");
    args.push(&to);
    let mut child = Command::new("rsync")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .map_err(|error| format!("rsync: {error}"))?;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            break status;
        }
        if first {
            tell(
                "Copying Nerdflix OS",
                3 + (used(TARGET) * 88 / total).min(88),
            );
        }
        thread::sleep(Duration::from_secs(1));
    };
    // 24: a file vanished while copying, which is normal on a running system.
    if status.success() || status.code() == Some(24) {
        Ok(())
    } else {
        Err("Copying failed. The drive may be damaged or full.".into())
    }
}

/// For computers without UEFI: the first 440 bytes and the small BIOS partition, both at the same place on every drive.
fn bios_start(from: &str, to: &str) -> Result<()> {
    let say = |error: std::io::Error| error.to_string();
    let mut input = File::open(from).map_err(say)?;
    let mut output = OpenOptions::new().write(true).open(to).map_err(say)?;
    for (at, size) in [(0, 440), (34 * 512, 2014 * 512)] {
        let mut bytes = vec![0; size];
        input.seek(SeekFrom::Start(at)).map_err(say)?;
        input.read_exact(&mut bytes).map_err(say)?;
        output.seek(SeekFrom::Start(at)).map_err(say)?;
        output.write_all(&bytes).map_err(say)?;
    }
    output.sync_all().map_err(say)
}

/// Puts Nerdflix first in the firmware's own list. Without it most computers still find the drive by themselves.
fn firmware_entry(disk: &str) {
    if !Path::new("/sys/firmware/efi/efivars").exists() {
        return;
    }
    for line in run("efibootmgr", &[]).unwrap_or_default().lines() {
        if let Some((number, name)) = line
            .strip_prefix("Boot")
            .and_then(|rest| rest.split_at_checked(4))
            && name.trim_start_matches(['*', ' ']).starts_with("Nerdflix")
        {
            let _ = run("efibootmgr", &["-q", "-B", "-b", number]);
        }
    }
    let file = if read("/sys/firmware/efi/fw_platform_size").as_deref() == Some("32") {
        "\\EFI\\BOOT\\BOOTIA32.EFI"
    } else {
        "\\EFI\\BOOT\\BOOTX64.EFI"
    };
    let args = [
        "-q", "-c", "-d", disk, "-p", "1", "-L", "Nerdflix", "-l", file,
    ];
    if let Err(error) = run("efibootmgr", &args) {
        eprintln!("no entry in the firmware: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn disk(name: &str, tran: &str, size: u64, parts: Value) -> Value {
        json!({ "name": name, "path": format!("/dev/{name}"), "type": "disk", "tran": tran, "rm": tran == "usb",
            "ro": false, "log-sec": 512, "size": size, "model": "Model ", "children": parts })
    }

    #[test]
    fn only_from_a_stick_and_only_to_an_inside_drive() {
        let root = json!([{ "mountpoints": ["/"] }]);
        let windows = json!([{ "fstype": "vfat" }, { "fstype": "ntfs" }]);
        let list = json!({ "blockdevices": [
            disk("sda", "sata", 500_000_000_000, windows),
            disk("sdb", "usb", 16_000_000_000, root.clone()),
            disk("sdc", "usb", 64_000_000_000, json!([])),
            disk("mmcblk0", "", 4_000_000_000, json!([])),
            disk("zram0", "", 16_000_000_000, json!([])) ] });
        let found = pick(&list);
        assert_eq!(found["stick"], "/dev/sdb");
        assert_eq!(found["disks"].as_array().unwrap().len(), 1);
        assert_eq!(found["disks"][0]["path"], "/dev/sda");
        assert_eq!(found["disks"][0]["holds"], "Windows");
        let inside = json!({ "blockdevices": [disk("sda", "sata", 500_000_000_000, root)] });
        assert_eq!(pick(&inside), json!({}));
    }

    #[test]
    fn names_and_start_file() {
        assert_eq!(part("/dev/sda", 2), "/dev/sda2");
        assert_eq!(part("/dev/nvme0n1", 2), "/dev/nvme0n1p2");
        let text = "search --no-floppy --label nerdflix --set=root\nlinux /vmlinuz root=LABEL=nerdflix ro\n";
        assert!(own_start(text, "1-2").unwrap().contains("root=UUID=1-2 ro"));
        assert!(own_start("other", "1-2").is_err());
    }
}
