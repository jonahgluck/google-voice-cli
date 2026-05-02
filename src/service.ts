import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, platform } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(here, "..");

const LABEL = "com.gv-sms.daemon";
const LAUNCHD_PLIST = join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
const SYSTEMD_UNIT = join(homedir(), ".config/systemd/user", "gv-sms.service");

function which(bin: string): string {
  try {
    return execFileSync("/usr/bin/which", [bin], { encoding: "utf8" }).trim();
  } catch {
    return bin;
  }
}

function buildLaunchdPlist(): string {
  const node = process.execPath;
  const tsx = which("tsx") || join(projectRoot, "node_modules/.bin/tsx");
  const cli = join(projectRoot, "src/cli.ts");
  const stateDir = join(homedir(), ".gv-sms");
  const stdout = join(stateDir, "stdout.log");
  const stderr = join(stateDir, "stderr.log");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>--import</string>
    <string>tsx</string>
    <string>${cli}</string>
    <string>daemon</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${projectRoot}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${dirname(node)}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>HOME</key>
    <string>${homedir()}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${stdout}</string>
  <key>StandardErrorPath</key>
  <string>${stderr}</string>
</dict>
</plist>
`;
}

function buildSystemdUnit(): string {
  const node = process.execPath;
  const cli = join(projectRoot, "src/cli.ts");
  return `[Unit]
Description=Google Voice SMS daemon (gv-sms)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${node} --import tsx ${cli} daemon run
WorkingDirectory=${projectRoot}
Restart=always
RestartSec=10
Environment=HOME=${homedir()}

[Install]
WantedBy=default.target
`;
}

export function installService(): { path: string; platform: string } {
  if (platform() === "darwin") {
    const dir = dirname(LAUNCHD_PLIST);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(LAUNCHD_PLIST, buildLaunchdPlist());
    try {
      execFileSync("/bin/launchctl", ["unload", LAUNCHD_PLIST], { stdio: "ignore" });
    } catch {}
    execFileSync("/bin/launchctl", ["load", LAUNCHD_PLIST], { stdio: "ignore" });
    return { path: LAUNCHD_PLIST, platform: "launchd" };
  }
  if (platform() === "linux") {
    const dir = dirname(SYSTEMD_UNIT);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(SYSTEMD_UNIT, buildSystemdUnit());
    try {
      execFileSync("/usr/bin/systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
      execFileSync("/usr/bin/systemctl", ["--user", "enable", "--now", "gv-sms.service"], { stdio: "ignore" });
    } catch (e: any) {
      throw new Error("systemctl failed: " + (e?.message ?? e));
    }
    return { path: SYSTEMD_UNIT, platform: "systemd" };
  }
  throw new Error(`unsupported platform: ${platform()}`);
}

export function uninstallService(): void {
  if (platform() === "darwin") {
    if (existsSync(LAUNCHD_PLIST)) {
      try {
        execFileSync("/bin/launchctl", ["unload", LAUNCHD_PLIST], { stdio: "ignore" });
      } catch {}
      try { unlinkSync(LAUNCHD_PLIST); } catch {}
    }
    return;
  }
  if (platform() === "linux") {
    try {
      execFileSync("/usr/bin/systemctl", ["--user", "disable", "--now", "gv-sms.service"], { stdio: "ignore" });
    } catch {}
    if (existsSync(SYSTEMD_UNIT)) try { unlinkSync(SYSTEMD_UNIT); } catch {}
    return;
  }
}

export function serviceStatus(): { installed: boolean; platform: string; path?: string; running?: boolean } {
  if (platform() === "darwin") {
    const installed = existsSync(LAUNCHD_PLIST);
    let running = false;
    if (installed) {
      try {
        const out = execFileSync("/bin/launchctl", ["list"], { encoding: "utf8" });
        running = out.split("\n").some((l) => l.includes(LABEL));
      } catch {}
    }
    return { installed, platform: "launchd", path: installed ? LAUNCHD_PLIST : undefined, running };
  }
  if (platform() === "linux") {
    const installed = existsSync(SYSTEMD_UNIT);
    let running = false;
    if (installed) {
      try {
        const out = execFileSync("/usr/bin/systemctl", ["--user", "is-active", "gv-sms.service"], { encoding: "utf8" });
        running = out.trim() === "active";
      } catch {}
    }
    return { installed, platform: "systemd", path: installed ? SYSTEMD_UNIT : undefined, running };
  }
  return { installed: false, platform: platform() };
}
