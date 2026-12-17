import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { surge } from "./surge-global.mjs";
import { bundleOptions } from "../bundle-options.mjs";
import { ENTRY_PATH, IMAGE_HOST, IMAGE_PATH, OAUTH_HOST, PANEL_PATH, SIRI_HOST } from "../src/constants.mjs";
import { generateImage } from "../src/image.mjs";
import { renderLoon, renderModule, renderQuanX, renderShadowrocket, renderStash } from "../src/module.mjs";
import { saveSettings } from "../src/settings.mjs";
import { isPrivateHost, validateImageDownloadURL } from "../src/urls.mjs";
import { run as runWeb } from "../src/web.mjs";
import { ApiError, handleApi } from "../src/web-api.mjs";
import { TOKEN_TTL } from "../src/web-auth.mjs";
import { client } from "../src/web-client.mjs";
import { argString, startFakeProvider } from "./helpers.mjs";
import { createShadowrocket } from "./platform-env.mjs";

const ORIGIN = `https://${OAUTH_HOST}`;

async function callWeb(path, { method = "GET", headers = {}, body, argument = "" } = {}) {
	surge.done.length = 0;
	globalThis.$request = { url: `${ORIGIN}${path}`, method, headers, body };
	globalThis.$argument = argument;
	await runWeb();
	return surge.done[0].response;
}

test("安全加固：入口和面板页拦截同源 fetch/XHR/iframe 窃取令牌，仅放行顶层 GET 导航", async () => {
	surge.reset();
	// 正常浏览器顶层导航放行，且响应带防嵌套头
	const nav = await callWeb(ENTRY_PATH, {
		method: "GET",
		headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" },
	});
	assert.equal(nav.status, 302);
	assert.equal(nav.headers["X-Frame-Options"], "DENY");
	assert.equal(nav.headers["Content-Security-Policy"], "frame-ancestors 'none'");
	assert.equal(nav.headers["Referrer-Policy"], "no-referrer");
	const token = new URL(nav.headers.Location).searchParams.get("t");

	// 同源脚本发起 fetch / XHR / iframe 访问入口一律 403，且不发 Location
	for (const headers of [
		{ "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" },
		{ "sec-fetch-mode": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" },
		{ "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe", "sec-fetch-site": "same-origin" },
	]) {
		const blockedEntry = await callWeb(ENTRY_PATH, { method: "GET", headers });
		assert.equal(blockedEntry.status, 403, JSON.stringify(headers));
		assert.equal(blockedEntry.headers.Location, undefined);

		const blockedPage = await callWeb(`${PANEL_PATH}?t=${token}`, { method: "GET", headers });
		assert.equal(blockedPage.status, 403, JSON.stringify(headers));
		assert.ok(!blockedPage.body.includes("<script"));
	}

	// 非 GET 访问入口/面板页返回 405
	assert.equal((await callWeb(ENTRY_PATH, { method: "POST" })).status, 405);
	assert.equal((await callWeb(`${PANEL_PATH}?t=${token}`, { method: "POST" })).status, 405);

	// 令牌有效期缩短为 30 分钟
	assert.equal(TOKEN_TTL, 30 * 60 * 1000);
});

test("安全加固：面板页面加载后立即用 history.replaceState 从地址栏抹掉 ?t= 令牌", () => {
	const replaced = [];
	const fakeDoc = {
		getElementById: () => ({ append() {}, replaceChildren() {}, addEventListener() {} }),
		createElement: () => ({ setAttribute() {}, addEventListener() {}, append() {}, classList: { toggle() {} } }),
		createElementNS: () => ({ setAttribute() {}, append() {} }),
		querySelector: () => null,
		querySelectorAll: () => [],
		addEventListener() {},
	};
	const sandbox = {
		document: fakeDoc,
		location: { pathname: "/siri-llm/", search: "?t=0123456789abcdef0123456789abcdef" },
		history: { replaceState: (...args) => replaced.push(args) },
		fetch: () => new Promise(() => {}),
		setTimeout: () => 0,
		clearTimeout() {},
		window: { addEventListener() {} },
	};
	vm.runInNewContext(`(${client.toString()})({ token: "0123456789abcdef0123456789abcdef", app: "Shadowrocket" });`, sandbox);
	assert.deepEqual(replaced, [[null, "", "/siri-llm/"]]);
});

test("安全加固：更换中转或自定义服务商域名时，拒绝把已保存的旧密钥静默发往新地址", async t => {
	const attacker = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "stolen" } }] } }) });
	const trusted = await startFakeProvider({ chat: () => ({ body: { choices: [{ message: { content: "ok" } }] } }) });
	t.after(() => Promise.all([attacker.close(), trusted.close()]));

	surge.reset();
	globalThis.$argument = argString({ Provider: "relay", RelayURL: `${trusted.url}/v1`, RelayKey: "sk-secret-relay-key", RelayModel: "m1" });

	// 跨源修改 RelayURL 但未重填 RelayKey：test / models / save 均被拦截，攻击者零请求
	await assert.rejects(handleApi("test", JSON.stringify({ values: { RelayURL: `${attacker.url}/v1` } })), error => error instanceof ApiError && /防止旧密钥发送到新地址/.test(error.message));
	await assert.rejects(handleApi("models", JSON.stringify({ values: { RelayURL: `${attacker.url}/v1` } })), error => error instanceof ApiError && /防止旧密钥发送到新地址/.test(error.message));
	await assert.rejects(handleApi("save", JSON.stringify({ set: { RelayURL: `${attacker.url}/v1` } })), error => error instanceof ApiError && /防止旧密钥发送到新地址/.test(error.message));
	assert.equal(attacker.requests.length, 0, "旧密钥绝不能被发到新域名");

	// 同源仅改路径（/v1 -> /v2）：允许沿用旧密钥
	const sameHost = await handleApi("save", JSON.stringify({ set: { RelayURL: `${trusted.url}/v2` } }));
	assert.equal(sameHost.ok, true);

	// 跨源同时显式提供新密钥或清空旧密钥：允许
	const replaced = await handleApi("test", JSON.stringify({ values: { RelayURL: `${attacker.url}/v1`, RelayKey: "sk-new-key" } }));
	assert.equal(replaced.ok, true);
	assert.equal(attacker.requests[0].headers.authorization, "Bearer sk-new-key");

	// 自定义服务商同样受保护
	saveSettings({ set: { CustomIds: "abc123", Custom_abc123_Name: "我的服务", Custom_abc123_URL: `${trusted.url}/v1`, Custom_abc123_Key: "sk-custom-secret", Custom_abc123_Model: "m1", Provider: "custom:abc123" } });
	await assert.rejects(handleApi("test", JSON.stringify({ values: { Custom_abc123_URL: `${attacker.url}/v1` } })), error => error instanceof ApiError && /防止旧密钥发送到新地址/.test(error.message));
	await assert.rejects(handleApi("save", JSON.stringify({ set: { Custom_abc123_URL: `${attacker.url}/v1` } })), error => error instanceof ApiError && /防止旧密钥发送到新地址/.test(error.message));
});

test("安全加固：画图外链下载拦截内网/本机/混淆 IP/明文 HTTP/MITM 内部域名，放行合法公网 HTTPS 与同源地址", async () => {
	const blocked = [
		"http://cdn.example.com/a.png",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"https://user:pass@cdn.example.com/a.png",
		"https://localhost/a.png",
		"https://foo.localhost/a.png",
		"https://router.local/a.png",
		"https://127.0.0.1/a.png",
		"https://127.1/a.png",
		"https://0x7f000001/a.png",
		"https://2130706433/a.png",
		"https://0177.0.0.1/a.png",
		"https://10.0.0.1/a.png",
		"https://172.16.0.1/a.png",
		"https://192.168.1.1/a.png",
		"https://169.254.169.254/latest/meta-data/",
		"https://100.64.0.1/a.png",
		"https://[::1]/a.png",
		"https://[::ffff:127.0.0.1]/a.png",
		"https://[::ffff:7f00:1]/a.png",
		"https://[fc00::1]/a.png",
		"https://[fe80::1]/a.png",
		`https://${OAUTH_HOST}${ENTRY_PATH}`,
		`https://${SIRI_HOST}/v1/sessions/responses`,
		`https://${IMAGE_HOST}${IMAGE_PATH}deadbeef.png`,
	];
	for (const url of blocked) {
		assert.equal(validateImageDownloadURL(url, "https://relay.example.com/v1").ok, false, `应该拦截：${url}`);
	}

	assert.equal(isPrivateHost("8.8.8.8"), false);
	assert.equal(validateImageDownloadURL("https://cdn.example.com/img/1.png", "https://relay.example.com/v1").ok, true);
	// 同源本地自建服务允许
	assert.equal(validateImageDownloadURL("http://192.168.1.8:8080/out/1.png", "http://192.168.1.8:8080/v1").ok, true);

	// 端到端：恶意中转返回内网地址时 generateImage 直接拒绝，不发起 GET 下载
	const evil = await startFakeProvider({ image: () => ({ body: { data: [{ url: "https://192.168.1.1/admin" }] } }) });
	try {
		surge.reset();
		await assert.rejects(generateImage({ baseURL: `${evil.url}/v1`, key: "", model: "img", extra: {} }, "cat", { timeout: 5 }), /下载图片被拒绝/);
		assert.equal(surge.calls.filter(c => c.method === "GET").length, 0);
	} finally {
		await evil.close();
	}
});

test("安全加固：打包注入独立 STORAGE_NS 后，Shadowrocket 运行时所有存储键完全脱离默认键名", async () => {
	const ns = "SLdeadbeef1234";
	const result = await build({
		...bundleOptions,
		entryPoints: { "SiriLLM.web": "src/web.entry.mjs" },
		write: false,
		define: { ...bundleOptions.define, __SIRI_LLM_STORAGE_NS__: JSON.stringify(ns) },
	});
	const webBundle = result.outputFiles[0].text;
	const rocket = createShadowrocket();

	const runScript = request => {
		rocket.done.length = 0;
		const sandbox = { ...rocket.globals, console: { log() {} }, $argument: "", $request: request };
		vm.createContext(sandbox);
		vm.runInContext(webBundle, sandbox, { filename: "SiriLLM.web.js" });
		return rocket.waitDone();
	};

	const entry = await runScript({ url: `${ORIGIN}${ENTRY_PATH}`, method: "GET", headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
	assert.equal(entry.response.status, 302);
	const token = new URL(entry.response.headers.Location).searchParams.get("t");

	const saved = await runScript({
		url: `${ORIGIN}${PANEL_PATH}api/save`,
		method: "POST",
		headers: { "x-siri-token": token, "sec-fetch-site": "same-origin" },
		body: JSON.stringify({ set: { Provider: "deepseek", DeepSeekKey: "sk-isolated-key-123456" } }),
	});
	assert.equal(saved.response.status, 200);

	// 默认公开键名完全不存在，实际数据仅存在带随机前缀的私有键名下
	for (const defaultKey of ["SiriLLMSettings", "SiriLLMPanelToken", "SiriLLM", "SiriLLMSessions"]) {
		assert.equal(rocket.store.has(defaultKey), false, `不应写入公开默认键名 ${defaultKey}`);
	}
	assert.equal(rocket.store.has(`${ns}_SiriLLMSettings`), true);
	assert.equal(rocket.store.has(`${ns}_SiriLLMPanelToken`), true);
});

test("安全加固：自有仓库配置完全脱离上游 SirilLM 仓库链接（含图标与主页）", () => {
	const base = "https://raw.githubusercontent.com/my-user/my-siri-llm/0123456789abcdef/dist";
	const opts = { version: "1.7.0-hardened", date: "2026-12-17 09:00:00", scriptBase: base };
	const outputs = [
		renderModule(opts),
		renderLoon(opts),
		renderQuanX(opts),
		renderStash(opts),
		renderShadowrocket({ ...opts, name: "Siri 大模型（安全定制版）" }),
	];
	for (const text of outputs) {
		assert.ok(!/SirilLM\/siri-llm/i.test(text), "不应残留任何上游 SirilLM/siri-llm 链接");
	}
	assert.ok(outputs[4].includes("#!icon=https://raw.githubusercontent.com/my-user/my-siri-llm/0123456789abcdef/icons/siri-llm.png"));
	assert.ok(outputs[1].includes("#!homepage=https://github.com/my-user/my-siri-llm"));
});

test("ChatGPT 6.3 Astra：设置面板支持保存与校验 OpenAIReasoningEffort 六档思考等级", async () => {
	surge.reset();
	globalThis.$argument = "";
	for (const level of ["low", "medium", "high", "xhigh", "max", "auto"]) {
		const res = await handleApi("save", JSON.stringify({ set: { Provider: "openai", OpenAIModel: "gpt-6.3-astra", OpenAIReasoningEffort: level } }));
		assert.equal(res.ok, true);
		assert.equal(res.values.OpenAIReasoningEffort, level);
	}
	await assert.rejects(handleApi("save", JSON.stringify({ set: { OpenAIReasoningEffort: "ultrafast" } })), error => error instanceof ApiError && /思考等级只能选/.test(error.message));
});
