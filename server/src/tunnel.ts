import { spawn, type ChildProcess } from "node:child_process";

export type TunnelStatus = { running: boolean; mode: "quick" | "token" | ""; url: string; connected: boolean; error: string };

/** What a cloudflared log line tells us: the random quick-tunnel address, or that a connection to Cloudflare is up. */
export function parseTunnelLine(line: string): { url?: string; connected?: boolean } {
  const url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line)?.[0];
  return { url, connected: /Registered tunnel connection/.test(line) || undefined };
}

/**
 * Runs `cloudflared` as a child process so an admin can start a public tunnel from Settings.
 * quick = a random https://….trycloudflare.com address; token = a tunnel you made in the Cloudflare dashboard (its hostname is set there).
 */
export class Tunnel {
  private child?: ChildProcess;
  private st: TunnelStatus = { running: false, mode: "", url: "", connected: false, error: "" };
  constructor(private port: number, private bin = process.env.CLOUDFLARED ?? "cloudflared") {}

  status(): TunnelStatus { return { ...this.st }; }

  start(mode: "quick" | "token", token?: string): TunnelStatus {
    this.stop();
    const args = mode === "quick" ? ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${this.port}`] : ["tunnel", "--no-autoupdate", "run"];
    // The token goes through the environment, not the command line, so it does not show in the process list.
    const c = spawn(this.bin, args, { env: { ...process.env, ...(token ? { TUNNEL_TOKEN: token } : {}) }, stdio: ["ignore", "ignore", "pipe"] });
    this.child = c;
    this.st = { running: true, mode, url: "", connected: false, error: "" };
    let buf = "";
    c.stderr!.on("data", (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split("\n"); buf = lines.pop() ?? "";
      for (const l of lines) { const p = parseTunnelLine(l); if (this.child === c) { if (p.url) this.st.url = p.url; if (p.connected) this.st.connected = true; } }
    });
    c.on("error", (e) => { if (this.child === c) this.st = { ...this.st, running: false, error: (e as NodeJS.ErrnoException).code === "ENOENT" ? "cloudflared is not installed on this server" : e.message }; });
    c.on("exit", (code) => { if (this.child === c) { this.child = undefined; this.st = { ...this.st, running: false, connected: false, error: this.st.error || (code ? `cloudflared stopped (exit ${code})` : "") }; } });
    return this.status();
  }

  stop(): TunnelStatus {
    const c = this.child;
    this.child = undefined;
    c?.kill();
    this.st = { running: false, mode: "", url: "", connected: false, error: "" };
    return this.status();
  }
}
