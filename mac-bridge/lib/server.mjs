import { createServer as createHttpServer, STATUS_CODES } from "node:http";
import { request as httpsRequest } from "node:https";
import { createSecureContext, TLSSocket } from "node:tls";
import { IMAGE_HOST, OAUTH_HOST, PATTERNS, SIRI_HOST } from "../../src/constants.mjs";
import { runScript } from "./runtime.mjs";

/** 只接管这三个主机，和手机模块的 MITM 主机名一致 */
export const HOSTS = [SIRI_HOST, OAUTH_HOST, IMAGE_HOST];

/** 四个拦截点：和 src/module.mjs 的 HOOKS 保持一致（请求体上限、超时、是否二进制） */
export const HOOKS = [
	{ name: "request", re: new RegExp(PATTERNS.request), body: 4194304, timeout: 120 },
	{ name: "account", re: new RegExp(PATTERNS.account), timeout: 30 },
	{ name: "image", re: new RegExp(PATTERNS.image), binary: true, timeout: 30 },
	{ name: "web", re: new RegExp(PATTERNS.web), body: 262144, timeout: 70 },
];

const HOP = /^(?:connection|keep-alive|proxy-connection|proxy-authorization|proxy-authenticate|te|trailer|transfer-encoding|upgrade|host)$/i;
const SKIP_LOCAL = /^(?:content-length|transfer-encoding|connection|keep-alive|content-encoding)$/i;

/** rawHeaders → 保留原始大小写的对象（同名的用逗号合并，和代理工具给脚本的 $request.headers 一样） */
export function headersObject(rawHeaders) {
	const out = {};
	for (let i = 0; i < rawHeaders.length; i += 2) {
		const name = rawHeaders[i];
		const existing = Object.keys(out).find(key => key.toLowerCase() === name.toLowerCase());
		if (existing) out[existing] = `${out[existing]}, ${rawHeaders[i + 1]}`;
		else out[name] = rawHeaders[i + 1];
	}
	return out;
}

const readBody = async (req, limit) => {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		chunks.push(chunk);
	}
	return { buffer: Buffer.concat(chunks), tooLarge: limit !== undefined && size > limit };
};

/**
 * 启动桥接服务：一个只监听本机的 HTTP 代理。
 * - Clash Verge 把三个千问主机的流量交给它（CONNECT host:443）；
 * - 它用本地 CA 签的证书解开 TLS，命中拦截点的交给 dist 里的脚本处理，其余原样转发给真正的千问；
 * - 其他任何主机的 CONNECT 一律拒绝（不是开放代理）。
 * @param {{port:number, host?:string, tls:{key:Buffer,cert:Buffer}, scripts:object, store:object, httpClient:object, log:Function, argument?:string, origin?:(url:URL)=>object}} options
 *   origin 仅测试用：把「原样转发」的目标改到本地假服务
 */
export function startBridge({ port, host = "127.0.0.1", tls, scripts, store, httpClient, log, argument, origin }) {
	let secureContext = createSecureContext({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.2" });
	const hostSet = new Set(HOSTS);

	/** 原样转发给真正的服务器（流式），用于没命中拦截点、或脚本说「放行」的请求 */
	function forward(req, res, { url, method, headers, body }) {
		const target = new URL(url);
		const outHeaders = {};
		for (const [name, value] of Object.entries(headers)) if (!HOP.test(name)) outHeaders[name] = value;
		if (body) {
			for (const name of Object.keys(outHeaders)) if (/^content-length$/i.test(name)) delete outHeaders[name];
			outHeaders["Content-Length"] = String(body.length);
		}
		const extra = origin ? origin(target) : {};
		const upstream = httpsRequest(
			{ host: target.hostname, port: target.port || 443, servername: target.hostname, path: `${target.pathname}${target.search}`, method, headers: { ...outHeaders, Host: target.host }, timeout: 120_000, ...extra },
			upRes => {
				const raw = [];
				for (let i = 0; i < upRes.rawHeaders.length; i += 2) if (!HOP.test(upRes.rawHeaders[i])) raw.push(upRes.rawHeaders[i], upRes.rawHeaders[i + 1]);
				res.writeHead(upRes.statusCode ?? 502, raw);
				upRes.pipe(res);
			},
		);
		upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
		upstream.on("error", error => {
			log("warn", `转发到 ${target.host} 失败：${error.code ?? error.message}`);
			if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Bad Gateway");
		});
		if (body) upstream.end(body);
		else req.pipe(upstream);
	}

	function sendLocal(res, response) {
		const status = Number(response.status) || 200;
		let body = response.body ?? "";
		if (body instanceof ArrayBuffer) body = Buffer.from(body);
		else if (ArrayBuffer.isView(body)) body = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
		else body = Buffer.from(String(body), "utf8");
		const headers = Object.fromEntries(Object.entries(response.headers ?? {}).filter(([name]) => !SKIP_LOCAL.test(name)));
		res.writeHead(status, STATUS_CODES[status] ?? "", { ...headers, "Content-Length": String(body.length) });
		res.end(body);
	}

	/** 解开 TLS 之后的 HTTP 请求 */
	const inner = createHttpServer(async (req, res) => {
		const hostName = String(req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
		if (!hostSet.has(hostName)) {
			res.writeHead(421).end();
			return;
		}
		const url = `https://${hostName}${req.url}`;
		const headers = headersObject(req.rawHeaders);
		const hook = HOOKS.find(item => item.re.test(url));
		if (!hook) return forward(req, res, { url, method: req.method, headers });

		const { buffer, tooLarge } = await readBody(req, hook.body);
		if (tooLarge) {
			log("warn", `${hook.name}：请求体超过 ${hook.body} 字节，按原样放行`);
			return forward(req, res, { url, method: req.method, headers, body: buffer });
		}
		const request = { url, method: req.method, headers, body: hook.body && buffer.length ? buffer.toString("utf8") : undefined };
		const started = Date.now();
		const payload = await runScript(scripts[hook.name], { request, store, httpClient, timeoutSec: hook.timeout, log, argument });
		log("info", `${hook.name} ${req.method} ${hostName}${url.slice(url.indexOf(hostName) + hostName.length).split("?")[0]} → ${payload?.response ? `本地响应 ${payload.response.status ?? 200}` : "放行给千问"}（${Date.now() - started} ms）`);
		if (payload?.response) return sendLocal(res, payload.response);
		const override = payload ?? {};
		const body = override.body === undefined ? buffer : Buffer.from(typeof override.body === "string" ? override.body : override.body);
		return forward(req, res, { url: override.url ?? url, method: override.method ?? req.method, headers: override.headers ?? headers, body: body.length ? body : undefined });
	});
	inner.on("clientError", (_, socket) => socket.destroy());

	/** 对外的代理入口 */
	const outer = createHttpServer((req, res) => {
		// 不是 CONNECT：只回答健康检查，其余拒绝（不当开放代理）
		if (req.url === "/" || req.url === "/health") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true, name: "siri-llm-mac-bridge", hosts: HOSTS }));
			return;
		}
		res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }).end("Forbidden");
	});
	outer.on("connect", (req, socket, head) => {
		const [targetHost, targetPort = "443"] = String(req.url).toLowerCase().split(":");
		if (!hostSet.has(targetHost) || targetPort !== "443") {
			log("warn", `拒绝 CONNECT ${req.url}：不在接管名单里`);
			socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
			return;
		}
		socket.on("error", () => socket.destroy());
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head?.length) socket.unshift(head);
		const tlsSocket = new TLSSocket(socket, { isServer: true, secureContext, ALPNProtocols: ["http/1.1"] });
		tlsSocket.on("error", error => {
			log("debug", `TLS 握手失败（${targetHost}）：${error.code ?? error.message}；如果反复出现，检查本地 CA 是否已在「系统」钥匙串里设为始终信任`);
			tlsSocket.destroy();
		});
		inner.emit("connection", tlsSocket);
	});
	outer.on("clientError", (_, socket) => socket.destroy());

	return new Promise((resolve, reject) => {
		outer.once("error", reject);
		outer.listen(port, host, () => {
			resolve({
				port: outer.address().port,
				/** 证书续签后换上新的 */
				updateTls: next => {
					secureContext = createSecureContext({ key: next.key, cert: next.cert, minVersion: "TLSv1.2" });
				},
				close: () =>
					new Promise(done => {
						outer.closeAllConnections?.();
						inner.closeAllConnections?.();
						outer.close(() => done());
					}),
			});
		});
	});
}
