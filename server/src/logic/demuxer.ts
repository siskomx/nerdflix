/** ffprobe/ffmpeg misdetect some MPEG-TS files (e.g. one that starts with a PNG: "png_pipe", 1x1 video), so name the demuxer for transport-stream extensions. */
export const demuxer = (path: string): string[] => (/\.(ts|mts|m2ts)$/i.test(path) ? ["-f", "mpegts"] : []);
