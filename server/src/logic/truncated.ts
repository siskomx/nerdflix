import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** True when an MP4/MOV file ends before its last top-level box does (an interrupted copy or upload). Reads a few headers, never the media. */
export function mp4Truncated(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size, h = Buffer.alloc(16);
    let pos = 0;
    while (pos + 8 <= size) {
      readSync(fd, h, 0, 16, pos);
      let len = h.readUInt32BE(0);
      if (len === 1) len = Number(h.readBigUInt64BE(8)); // 64-bit size follows the type
      else if (len === 0) return false; // box runs to the end of the file by definition
      if (len < 8) return false; // not a box we understand: leave it to ffprobe
      if (pos + len > size) return true;
      pos += len;
    }
    return false;
  } finally { closeSync(fd); }
}
