import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

export type TailscaleStatus = { available: boolean; state: "off" | "starting" | "login" | "connected"; loginUrl: string; name: string; ips: string[]; url: string; error: string };

/** Turns `tailscale status --json` into what the panel shows. The login link appears while the node waits for you to sign in. */
export function parseStatus(j: { BackendState?: string; AuthURL?: string; Self?: { DNSName?: string; TailscaleIPs?: string[] } } | null, httpsUrl: string): Pick<TailscaleStatus, "state" | "loginUrl" | "name" | "ips" | "url"> {
  const name = (j?.Self?.DNSName ?? "").replace(/\.$/, "");
  const ips = j?.Self?.TailscaleIPs ?? [];
  if (j?.BackendState === "Running") return { state: "connected", loginUrl: "", name, ips, url: httpsUrl };
  if (j?.BackendState === "NeedsLogin" || j?.AuthURL) return { state: "login", loginUrl: j?.AuthURL ?? "", name, ips, url: "" };
  return { state: j?.BackendState ? "starting" : "off", loginUrl: "", name, ips, url: "" };
}

/**
 * Runs tailscaled in userspace mode inside the container (no TUN device or extra privileges) and drives it with the tailscale CLI,
 * so an admin can join the tailnet from Settings. The node's state lives in the data volume.
 */
export class Tailscale {
  private daemon?: ChildProcess;
  private err = "";
  private scheme = "https";
  private sock: string;
  private dir: string;
  constructor(private port: number, dataDir: string, private bin = process.env.TAILSCALE ?? "tailscale", private daemonBin = process.env.TAILSCALED ?? "tailscaled") {
    this.dir = `${dataDir}/tailscale`;
    this.sock = `${this.dir}/tailscaled.sock`;
  }

  private cli(...args: string[]) { return run(this.bin, ["--socket", this.sock, ...args], { timeout: 20_000 }); }

  private startDaemon() {
    if (this.daemon) return;
    mkdirSync(this.dir, { recursive: true });
    const d = spawn(this.daemonBin, ["--tun=userspace-networking", "--state", `${this.dir}/tailscaled.state`, "--socket", this.sock], { stdio: "ignore" });
    this.daemon = d;
    d.on("error", (e) => { this.err = (e as NodeJS.ErrnoException).code === "ENOENT" ? "Tailscale is not installed on this server" : e.message; this.daemon = undefined; });
    d.on("exit", () => { if (this.daemon === d) this.daemon = undefined; });
  }

  async status(): Promise<TailscaleStatus> {
    const base = { available: true, state: "off" as const, loginUrl: "", name: "", ips: [] as string[], url: "", error: this.err };
    if (!this.daemon) return base;
    try {
      const j = JSON.parse((await this.cli("status", "--json")).stdout);
      const s = parseStatus(j, "");
      return { ...base, ...s, url: s.state === "connected" && s.name ? `${this.scheme}://${s.name}` : "" };
    } catch { return { ...base, state: "starting" }; }
  }

  /** Start the daemon and sign in: with an auth key, or (no key) get a login link from status(). */
  async connect(authKey?: string): Promise<void> {
    this.err = "";
    this.startDaemon();
    await new Promise((r) => setTimeout(r, 1500));
    // `up` waits for sign-in when it has no key, so do not await it; status() reports the login link meanwhile.
    // The key goes through a private file, not the command line, so it does not show in the process list.
    const keyFile = `${this.dir}/authkey`;
    if (authKey) writeFileSync(keyFile, authKey, { mode: 0o600 });
    const args = ["--socket", this.sock, "up", "--hostname=nerdflix", "--accept-dns=false", ...(authKey ? ["--auth-key=file:" + keyFile] : [])];
    const up = spawn(this.bin, args, { stdio: "ignore" });
    up.on("error", (e) => { this.err = (e as NodeJS.ErrnoException).code === "ENOENT" ? "Tailscale is not installed on this server" : e.message; });
    up.on("exit", (code) => { rmSync(keyFile, { force: true }); if (code === 0) void this.serve(); });
  }

  /** Publish this server on the tailnet over https (needs HTTPS enabled for the tailnet), else plain http on port 80. */
  private async serve() {
    this.scheme = "https";
    try { await this.cli("serve", "--bg", "--https=443", `http://127.0.0.1:${this.port}`); }
    catch { this.scheme = "http"; await this.cli("serve", "--bg", "--http=80", `http://127.0.0.1:${this.port}`).catch((e) => { this.err = e.message; }); }
  }

  async disconnect(): Promise<void> {
    await this.cli("serve", "reset").catch(() => {});
    await this.cli("logout").catch(() => {});
    this.daemon?.kill();
    this.daemon = undefined;
  }

  stop() { this.daemon?.kill(); this.daemon = undefined; }
}
