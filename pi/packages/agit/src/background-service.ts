import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { agitPaths, atomicWrite } from "./config.ts";

export const BACKGROUND_SERVICE_LABEL = "com.agentgit.watch";

export interface BackgroundServiceFile {
	path: string;
	content: string;
}

export interface BackgroundServiceDefinition {
	files: BackgroundServiceFile[];
}

function xml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function systemdArgument(value: string): string {
	return `"${value.replace(/%/g, "%%").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function serviceArguments(home: string, executable: string, execArgv: string[]): string[] {
	return [process.execPath, ...execArgv, executable, "--home", resolve(home), "watch"];
}

export function backgroundServiceDefinition(
	platform: NodeJS.Platform,
	home: string,
	executable: string,
	execArgv: string[] = [],
): BackgroundServiceDefinition {
	const args = serviceArguments(home, executable, execArgv);
	if (platform === "darwin") {
		const paths = agitPaths(home);
		const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${BACKGROUND_SERVICE_LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${args.map((arg) => `\t\t<string>${xml(arg)}</string>`).join("\n")}
	</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>ThrottleInterval</key><integer>30</integer>
	<key>StandardOutPath</key><string>${xml(join(paths.home, "watch.stdout.log"))}</string>
	<key>StandardErrorPath</key><string>${xml(join(paths.home, "watch.stderr.log"))}</string>
</dict>
</plist>
`;
		return {
			files: [{ path: join(homedir(), "Library", "LaunchAgents", `${BACKGROUND_SERVICE_LABEL}.plist`), content }],
		};
	}
	if (platform === "linux") {
		const content = `[Unit]
Description=Agent Git task discovery
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart=${args.map(systemdArgument).join(" ")}
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`;
		return {
			files: [
				{
					path: join(homedir(), ".config", "systemd", "user", `${BACKGROUND_SERVICE_LABEL}.service`),
					content,
				},
			],
		};
	}
	throw new Error(`Background service installation is not supported on ${platform}`);
}

function run(command: string, args: string[], allowFailure = false): void {
	const result = spawnSync(command, args, { encoding: "utf8", env: process.env, stdio: "pipe" });
	if (!allowFailure && (result.error || result.status !== 0)) {
		throw new Error(`${command} failed: ${result.error?.message ?? result.stderr.trim()}`);
	}
}

function launchdDomain(): string {
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("Cannot determine the current user ID for launchd");
	return `gui/${uid}`;
}

export function installBackgroundService(home: string): string[] {
	const executable = process.argv[1];
	if (!executable) throw new Error("Cannot locate the agit CLI for the background service");
	const definition = backgroundServiceDefinition(process.platform, home, resolve(executable), process.execArgv);
	for (const file of definition.files) {
		mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
		atomicWrite(file.path, file.content, 0o600);
	}
	if (process.platform === "darwin") {
		const domain = launchdDomain();
		run("launchctl", ["bootout", `${domain}/${BACKGROUND_SERVICE_LABEL}`], true);
		run("launchctl", ["bootstrap", domain, definition.files[0].path]);
	} else if (process.platform === "linux") {
		run("systemctl", ["--user", "daemon-reload"]);
		run("systemctl", ["--user", "enable", "--now", `${BACKGROUND_SERVICE_LABEL}.service`]);
	}
	return definition.files.map((file) => file.path);
}

export function uninstallBackgroundService(home: string): string[] {
	const definition = backgroundServiceDefinition(process.platform, home, process.argv[1] ?? "agit", process.execArgv);
	if (process.platform === "darwin") {
		run("launchctl", ["bootout", `${launchdDomain()}/${BACKGROUND_SERVICE_LABEL}`], true);
	} else if (process.platform === "linux") {
		run("systemctl", ["--user", "disable", "--now", `${BACKGROUND_SERVICE_LABEL}.service`], true);
	}
	for (const file of definition.files) rmSync(file.path, { force: true });
	if (process.platform === "linux") run("systemctl", ["--user", "daemon-reload"]);
	return definition.files.map((file) => file.path);
}
