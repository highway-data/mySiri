import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

/** 不往模型服务商发的请求头：代理工具专用的控制头，以及由 fetch 自己算的头 */
const SKIP_OUTBOUND = /^(?:x-surge-.*|x-stash-.*|host|content-length|connection|keep-alive|proxy-connection|transfer-encoding)$/i;

/**
 * 读取打包好的脚本（dist/SiriLLM.*.js），预编译成 vm.Script。
 * @param {string} distDir dist 目录
 * @param {string[]} names 脚本名，如 ["request","account","image","web"]
 */
export function loadScripts(distDir, names) {
	return Object.fromEntries(
		names.map(name => {
			const filename = `SiriLLM.${name}.js`;
			const code = readFileSync(join(distDir, filename), "utf8");
			return [name, new vm.Script(code, { filename })];
		}),
	);
}

/**
 * 模拟 Shadowrocket 的 $httpClient：用 Node 的 fetch 真实发请求。
 * 在 Clash Verge 的 TUN 模式下，这些请求会按 Clash 的规则正常走代理。
 * @param {{log:(level:string,...args:any[])=>void, fetchImpl?:typeof fetch}} options
 */
export function createHttpClient({ log, fetchImpl = fetch }) {
	const client = {};
	for (const method of ["get", "post", "put", "delete", "head", "options", "patch"]) {
		client[method] = (options, callback) => {
			const opts = typeof options === "string" ? { url: options } : { ...options };
			const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).filter(([name]) => !SKIP_OUTBOUND.test(name)));
			const hasBody = method !== "get" && method !== "head" && opts.body !== undefined && opts.body !== null;
			const timeout = Math.max(1, Number(opts.timeout) || 5);
			fetchImpl(opts.url, {
				method: method.toUpperCase(),
				headers,
				body: hasBody ? opts.body : undefined,
				redirect: "follow",
				signal: AbortSignal.timeout(timeout * 1000),
			})
				.then(async res => {
					const body = opts["binary-mode"] ? new Uint8Array(await res.arrayBuffer()) : await res.text();
					callback(null, { status: res.status, statusCode: res.status, headers: Object.fromEntries(res.headers) }, body);
				})
				.catch(error => {
					const reason = String(error?.cause?.code ?? error?.name ?? error?.message ?? error);
					log("warn", `出站请求失败 ${method.toUpperCase()} ${safeOrigin(opts.url)}：${reason}`);
					callback(reason);
				});
		};
	}
	return client;
}

/** 日志里只记来源（协议 + 主机），不记路径和查询参数，避免把密钥类参数写进日志 */
export function safeOrigin(url) {
	try {
		return new URL(url).origin;
	} catch {
		return "(无效地址)";
	}
}

/**
 * 在一个全新的沙盒里跑一次脚本，返回 $done 收到的参数；超时返回 null（按代理工具的习惯：原样放行）。
 * 沙盒伪装成 Shadowrocket（存在 $rocket），因此：没有模块参数，所有设置都在网页设置面板里改。
 * @param {vm.Script} script 预编译的脚本
 * @param {{request:object, store:object, httpClient:object, timeoutSec:number, log:Function, argument?:string}} options
 * @returns {Promise<object|null>}
 */
export function runScript(script, { request, store, httpClient, timeoutSec, log, argument }) {
	return new Promise(resolve => {
		let finished = false;
		const finish = payload => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			resolve(payload);
		};
		const timer = setTimeout(() => {
			log("warn", `脚本超过 ${timeoutSec} 秒没有结束，按原样放行`);
			finish(null);
		}, timeoutSec * 1000);
		const sandbox = {
			console: { log: (...args) => log("script", args.join(" ")) },
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
			crypto: webcrypto,
			TextEncoder,
			TextDecoder,
			URL,
			URLSearchParams,
			atob,
			btoa,
			$rocket: {},
			$argument: argument,
			$request: request,
			$persistentStore: store,
			$httpClient: httpClient,
			$notification: { post: (title, subtitle, body) => log("notify", [title, subtitle, body].filter(Boolean).join(" | ")) },
			$done: payload => finish(payload ?? {}),
		};
		try {
			vm.createContext(sandbox);
			script.runInContext(sandbox);
		} catch (error) {
			log("error", `脚本出错，按原样放行：${error?.message ?? error}`);
			finish(null);
		}
	});
}
