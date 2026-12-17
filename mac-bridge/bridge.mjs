#!/usr/bin/env node
/**
 * Siri 大模型 · Mac 本地桥接（配合 Clash Verge / Mihomo 使用）
 *
 *   node mac-bridge/bridge.mjs init     生成本地 CA 和证书，打印信任证书的命令
 *   node mac-bridge/bridge.mjs          启动桥接（默认监听 127.0.0.1:18443）
 *
 * 环境变量：
 *   SIRI_BRIDGE_PORT   监听端口，默认 18443（要和 Clash Verge 扩展脚本里的一致）
 *   SIRI_BRIDGE_HOME   数据目录，默认 ~/Library/Application Support/SiriLLM-Bridge
 *   SIRI_BRIDGE_LOG    日志等级：error / warn / info / debug，默认 info
 *
 * 脚本逻辑直接复用本仓库 dist/SiriLLM.*.js（和手机上跑的是同一份），设置面板、密钥、会话都存在本机数据目录里。
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CA_NAME, ensureCerts } from "./lib/certs.mjs";
import { createHttpClient, loadScripts } from "./lib/runtime.mjs";
import { HOOKS, HOSTS, startBridge } from "./lib/server.mjs";
import { createFileStore } from "./lib/store.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.SIRI_BRIDGE_HOME || join(homedir(), "Library", "Application Support", "SiriLLM-Bridge");
const PORT = Number(process.env.SIRI_BRIDGE_PORT) || 18443;
const LEVELS = { error: 0, warn: 1, notify: 1, info: 2, script: 3, debug: 3 };
const LEVEL = LEVELS[String(process.env.SIRI_BRIDGE_LOG || "info").toLowerCase()] ?? 2;

const log = (level, ...args) => {
	if ((LEVELS[level] ?? 2) > LEVEL) return;
	const now = new Date();
	const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().replace("T", " ").slice(0, 19);
	console.log(`[${stamp}] [${level}] ${args.join(" ")}`);
};

const trustHint = caPath =>
	[
		"把本地 CA 加入「系统」钥匙串并设为始终信任（只需做一次，会要求输入开机密码）：",
		`  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${caPath}"`,
		"以后不用了，可以这样删掉：",
		`  sudo security delete-certificate -c "${CA_NAME}" /Library/Keychains/System.keychain`,
		"这张 CA 带名称约束，只能签 qianwen.com 和千问图片主机的证书，不能用来冒充其他网站。",
	].join("\n");

const command = process.argv[2] ?? "start";
const certs = ensureCerts({ home: HOME, hosts: HOSTS });

if (command === "init") {
	console.log(`数据目录：${HOME}`);
	console.log(certs.created ? "已生成本地 CA 与证书。" : "本地 CA 与证书已存在，且仍在有效期内。");
	console.log(trustHint(certs.caPath));
	console.log(`\nClash Verge 扩展脚本：${join(here, "clash-verge-script.js")}`);
	process.exit(0);
}

if (command !== "start") {
	console.error(`不认识的命令：${command}（可用：init、start）`);
	process.exit(2);
}

process.on("unhandledRejection", error => log("error", `未处理的异常：${error?.message ?? error}`));
process.on("uncaughtException", error => log("error", `未捕获的异常：${error?.stack ?? error}`));

const scripts = loadScripts(join(here, "..", "dist"), HOOKS.map(hook => hook.name));
const store = createFileStore(join(HOME, "store.json"));
const httpClient = createHttpClient({ log });
const bridge = await startBridge({ port: PORT, tls: certs, scripts, store, httpClient, log });

log("info", `Siri 大模型 Mac 桥接已启动：127.0.0.1:${bridge.port}，接管 ${HOSTS.join("、")}`);
log("info", `数据目录：${HOME}`);
log("info", "设置面板：在 Mac 浏览器打开 https://oauth2-open.qianwen.com/gateway/oauth/banned");
if (certs.created) log("warn", `刚生成了新的本地 CA，记得先信任它：\n${trustHint(certs.caPath)}`);

// 每天检查一次证书，快到期时自动续签并热更新
setInterval(
	() => {
		try {
			const next = ensureCerts({ home: HOME, hosts: HOSTS });
			if (next.created) {
				bridge.updateTls(next);
				log("info", "叶子证书已续签");
			}
		} catch (error) {
			log("error", `续签证书失败：${error?.message ?? error}`);
		}
	},
	24 * 3600 * 1000,
).unref();

const stop = async () => {
	log("info", "正在退出");
	await bridge.close();
	process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
