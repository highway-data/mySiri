import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect as tlsConnect } from "node:tls";
import { build } from "esbuild";
import { bundleOptions } from "../bundle-options.mjs";
import { ensureCerts } from "../mac-bridge/lib/certs.mjs";
import { createHttpClient, loadScripts } from "../mac-bridge/lib/runtime.mjs";
import { HOOKS, HOSTS, startBridge } from "../mac-bridge/lib/server.mjs";
import { createFileStore } from "../mac-bridge/lib/store.mjs";
import { argString, joinDeltas, parseFrames, reply, siriBody, startUpstream } from "./helpers.mjs";

/**
 * Mac 本地桥接：真的起一个只监听本机的代理，用 CONNECT + TLS 走一遍，
 * 脚本跑的是和发布一样的打包产物（在内存里打包到临时目录）。需要 openssl，没有就跳过。
 */
const hasOpenssl = (() => {
	try {
		execFileSync(existsSync("/usr/bin/openssl") ? "/usr/bin/openssl" : "openssl", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

const work = mkdtempSync(join(tmpdir(), "siri-bridge-test-"));
const home = join(work, "home");
const dist = join(work, "dist");

async function setup(t, { argument } = {}) {
	const { outputFiles } = await build({ ...bundleOptions, outdir: dist, write: false, logLevel: "silent" });
	for (const file of outputFiles) {
		execFileSync("mkdir", ["-p", dist]);
		writeFileSync(file.path, file.text);
	}
	const certs = ensureCerts({ home, hosts: HOSTS });
	const logs = [];
	const log = (level, ...args) => logs.push(`[${level}] ${args.join(" ")}`);
	const store = createFileStore(join(home, "store.json"));
	// 假的千问原站：没命中拦截点、或脚本放行的请求会到这里
	const origin = createHttpsServer({ key: certs.key, cert: certs.cert }, (req, res) => {
		const chunks = [];
		req.on("data", chunk => chunks.push(chunk));
		req.on("end", () => {
			res.writeHead(200, { "content-type": "application/json", "x-origin": "fake-qianwen" });
			res.end(JSON.stringify({ origin: true, path: req.url, method: req.method, host: req.headers.host, body: Buffer.concat(chunks).toString() }));
		});
	});
	await new Promise(resolve => origin.listen(0, "127.0.0.1", resolve));
	const originPort = origin.address().port;
	const bridge = await startBridge({
		port: 0,
		tls: certs,
		scripts: loadScripts(dist, HOOKS.map(hook => hook.name)),
		store,
		httpClient: createHttpClient({ log }),
		log,
		argument,
		origin: () => ({ host: "127.0.0.1", port: originPort, ca: certs.ca }),
	});
	t.after(async () => {
		await bridge.close();
		origin.closeAllConnections();
		await new Promise(resolve => origin.close(resolve));
	});
	return { bridge, certs, logs, store };
}

/** 像 Clash 的 http 出站那样：先 CONNECT，再在隧道里做 TLS，然后发一个 HTTP/1.1 请求 */
function viaBridge(bridge, ca, { host, path, method = "GET", headers = {}, body }) {
	return new Promise((resolve, reject) => {
		const connectReq = httpRequest({ host: "127.0.0.1", port: bridge.port, method: "CONNECT", path: `${host}:443` });
		connectReq.on("connect", (res, socket) => {
			if (res.statusCode !== 200) {
				socket.destroy();
				resolve({ connectStatus: res.statusCode });
				return;
			}
			const tls = tlsConnect({ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] }, () => {
				const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
				const lines = [`${method} ${path} HTTP/1.1`, `Host: ${host}`, "Connection: close", `Content-Length: ${payload.length}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", ""];
				tls.write(Buffer.concat([Buffer.from(lines.join("\r\n")), payload]));
			});
			const chunks = [];
			tls.on("data", chunk => chunks.push(chunk));
			tls.on("end", () => {
				const raw = Buffer.concat(chunks);
				const split = raw.indexOf("\r\n\r\n");
				const head = raw.subarray(0, split).toString();
				const [statusLine, ...headerLines] = head.split("\r\n");
				const responseHeaders = Object.fromEntries(headerLines.map(line => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
				let rest = raw.subarray(split + 4);
				if (/chunked/i.test(responseHeaders["transfer-encoding"] ?? "")) {
					const parts = [];
					while (rest.length) {
						const lineEnd = rest.indexOf("\r\n");
						const size = Number.parseInt(rest.subarray(0, lineEnd).toString(), 16);
						if (!size) break;
						parts.push(rest.subarray(lineEnd + 2, lineEnd + 2 + size));
						rest = rest.subarray(lineEnd + 2 + size + 2);
					}
					rest = Buffer.concat(parts);
				}
				resolve({ status: Number(statusLine.split(" ")[1]), headers: responseHeaders, body: rest });
			});
			tls.on("error", reject);
		});
		connectReq.on("error", reject);
		connectReq.end();
	});
}

test.after(() => rmSync(work, { recursive: true, force: true }));

test("Mac 桥接：本地 CA 带名称约束，叶子证书覆盖三个主机，私钥权限 0600", { skip: !hasOpenssl }, () => {
	const certs = ensureCerts({ home, hosts: HOSTS });
	const ca = new X509Certificate(certs.ca);
	const leaf = new X509Certificate(certs.cert);
	assert.ok(leaf.checkIssued(ca));
	for (const host of HOSTS) assert.ok(leaf.checkHost(host), `叶子证书应覆盖 ${host}`);
	assert.equal(leaf.checkHost("www.apple.com"), undefined);
	const text = execFileSync(existsSync("/usr/bin/openssl") ? "/usr/bin/openssl" : "openssl", ["x509", "-in", certs.caPath, "-noout", "-text"]).toString();
	assert.match(text, /Name Constraints: critical/);
	assert.match(text, /DNS:qianwen\.com/);
	for (const file of ["ca.key", "leaf.key"]) assert.equal(statSync(join(home, file)).mode & 0o777, 0o600, `${file} 应为 0600`);
	assert.equal(statSync(home).mode & 0o777, 0o700);
	// 再调一次不会重签
	assert.equal(ensureCerts({ home, hosts: HOSTS }).created, false);
});

test("Mac 桥接：Siri 对话经 CONNECT + TLS 交给打包脚本，回答来自配置的模型", { skip: !hasOpenssl }, async t => {
	const up = await startUpstream((_, res) => reply(res, { choices: [{ message: { content: "来自 Mac 桥接的回答" } }] }));
	t.after(() => up.close());
	const { bridge, certs } = await setup(t, { argument: argString({ Provider: "relay", RelayURL: `${up.url}/v1`, RelayModel: "m", RelayKey: "k" }) });
	const out = await viaBridge(bridge, certs.ca, {
		host: "prod-yabuli.qianwen.com",
		path: "/v1/sessions/responses",
		method: "POST",
		headers: { "Content-Type": "application/json", "User-Agent": "Siri/1.0" },
		body: siriBody([{ type: "text", text: "嘿Siri你好" }]),
	});
	assert.equal(out.status, 200);
	assert.equal(joinDeltas(parseFrames(out.body.toString())).json.content, "来自 Mac 桥接的回答");
	assert.equal(up.requests.length, 1);
});

test("Mac 桥接：设置面板入口只放行顶层导航并跳到带令牌的面板；存储落盘且权限 0600", { skip: !hasOpenssl }, async t => {
	const { bridge, certs } = await setup(t);
	const entry = await viaBridge(bridge, certs.ca, {
		host: "oauth2-open.qianwen.com",
		path: "/gateway/oauth/banned",
		headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "none" },
	});
	assert.equal(entry.status, 302);
	assert.match(entry.headers.location, /\/siri-llm\/\?t=[0-9a-f]+/);
	const page = await viaBridge(bridge, certs.ca, { host: "oauth2-open.qianwen.com", path: entry.headers.location.replace(/^https:\/\/[^/]+/, ""), headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "same-origin" } });
	assert.equal(page.status, 200);
	assert.match(page.body.toString(), /<html/i);
	assert.equal(statSync(join(home, "store.json")).mode & 0o777, 0o600);
	// fetch 方式拿入口（同源脚本窃取令牌）仍然被挡
	const fetched = await viaBridge(bridge, certs.ca, { host: "oauth2-open.qianwen.com", path: "/gateway/oauth/banned", headers: { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Site": "same-origin" } });
	assert.notEqual(fetched.status, 302);
});

test("Mac 桥接：接管开关关掉时，脚本放行，原请求（含请求体）交回千问", { skip: !hasOpenssl }, async t => {
	const { bridge, certs } = await setup(t, { argument: argString({ Provider: "relay", RelayURL: "http://127.0.0.1:9/v1", RelayModel: "m", EnableChat: "0" }) });
	const body = siriBody([{ type: "text", text: "嘿Siri你好" }]);
	const out = await viaBridge(bridge, certs.ca, { host: "prod-yabuli.qianwen.com", path: "/v1/sessions/responses", method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Siri/1.0" }, body });
	assert.equal(out.status, 200);
	assert.equal(out.headers["x-origin"], "fake-qianwen");
	assert.equal(JSON.parse(out.body.toString()).body, JSON.stringify(body));
});

test("Mac 桥接：没命中拦截点的请求原样转发给千问；不在名单里的主机拒绝 CONNECT", { skip: !hasOpenssl }, async t => {
	const { bridge, certs } = await setup(t);
	const passed = await viaBridge(bridge, certs.ca, { host: "prod-yabuli.qianwen.com", path: "/v1/other?x=1", method: "POST", body: { hi: 1 } });
	assert.equal(passed.status, 200);
	assert.equal(passed.headers["x-origin"], "fake-qianwen");
	const echoed = JSON.parse(passed.body.toString());
	assert.equal(echoed.path, "/v1/other?x=1");
	assert.equal(echoed.host, "prod-yabuli.qianwen.com");
	assert.equal(echoed.body, JSON.stringify({ hi: 1 }));

	const denied = await viaBridge(bridge, certs.ca, { host: "api.openai.com", path: "/" });
	assert.equal(denied.connectStatus, 403);
});
