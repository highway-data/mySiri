import { IMAGE_HOST, IMAGE_PATH, OAUTH_HOST, SIRI_HOST } from "./constants.mjs";

/**
 * 服务商地址的整理与安全校验。放在单独的文件里，config.mjs（解析配置）、custom.mjs（自定义服务商）和 image.mjs（画图下载）都要用，互相引用会绕成圈。
 * 注意：不依赖全局 URL 类，保证在 Quantumult X / Loon 等精简 JS 引擎里同样可用。
 */

/** Azure OpenAI 没指定 api-version 时用的版本（正式发布的版本） */
export const DEFAULT_AZURE_VERSION = "2024-10-21";

/** Gemini 原生接口的地址前缀（画图用 :generateContent） */
export const GEMINI_ROOT = "https://generativelanguage.googleapis.com/v1beta";

/**
 * 这个地址是不是 Google 的 Gemini 接口（官方的 OpenAI 兼容地址 …/v1beta/openai 也算）。
 * @param {string} url 服务商地址
 * @returns {boolean} 是 generativelanguage.googleapis.com 就返回 true
 */
export const isGeminiURL = url => /^https:\/\/generativelanguage\.googleapis\.com(?:[/:?#]|$)/i.test(url.trim());

/**
 * 规范中转地址：必须以 http(s):// 开头；只写了域名时自动补 /v1。
 * @param {string} raw 用户填写的地址
 * @returns {string} 规范后的地址；不合法时返回空字符串
 */
export function normalizeRelayURL(raw) {
	const url = raw.trim().replace(/\/+$/, "");
	if (!/^https?:\/\/[^/\s]+/i.test(url)) return "";
	return /^https?:\/\/[^/]+$/i.test(url) ? `${url}/v1` : url;
}

/**
 * 整理 Azure OpenAI 的地址。Azure 的接口是 {资源地址}/openai/deployments/{部署名}/chat/completions?api-version=…，
 * 所以这里只留下资源地址：用户多写的 /openai、/openai/v1、/openai/deployments/…（整条接口地址）都去掉；
 * 地址后面带的 ?api-version=… 单独取出来，没带就用默认版本。不会自动补 /v1（Azure 没有这一段）。
 * @param {string} raw 用户填写的地址
 * @returns {{baseURL:string,apiVersion:string}|null} 资源地址和 api-version；不合法时返回 null
 */
export function normalizeAzureURL(raw) {
	const text = raw.trim();
	const cut = text.indexOf("?");
	const head = (cut < 0 ? text : text.slice(0, cut)).replace(/\/+$/, "");
	if (!/^https?:\/\/[^/\s]+/i.test(head)) return null;
	const query = cut < 0 ? "" : text.slice(cut + 1);
	const version = /(?:^|&)api-version=([^&#\s]+)/i.exec(query)?.[1];
	return { baseURL: head.replace(/\/openai(?:\/(?:deployments\/[^/]+(?:\/.*)?|v1(?:\/.*)?))?$/i, ""), apiVersion: version ?? DEFAULT_AZURE_VERSION };
}

/**
 * 纯 JS 解析 http(s) URL（不依赖全局 URL，兼容所有代理工具脚本引擎）。
 * @param {string} raw 原始网址
 * @returns {{protocol:string,hasAuth:boolean,hostname:string,port:string,origin:string,pathname:string,href:string}|null} 解析结果；无效时返回 null
 */
function parseHttpUrl(raw) {
	const text = String(raw ?? "").trim();
	if (!text || /[\s\u0000-\u001f\u007f]/.test(text)) return null;
	const match = /^(https?):\/\/([^/?#\\]+)([^#]*)(?:#.*)?$/i.exec(text);
	if (!match) return null;
	const protocol = `${match[1].toLowerCase()}:`;
	const authority = match[2];
	const rest = match[3] || "/";
	const pathname = rest.split("?")[0] || "/";
	const hasAuth = authority.includes("@");
	const hostPort = hasAuth ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
	let hostname = "";
	let port = "";
	if (hostPort.startsWith("[")) {
		const end = hostPort.indexOf("]");
		if (end < 0) return null;
		hostname = hostPort.slice(0, end + 1).toLowerCase();
		const tail = hostPort.slice(end + 1);
		if (tail) {
			if (!/^:\d{1,5}$/.test(tail)) return null;
			port = tail.slice(1);
		}
	} else {
		const colon = hostPort.lastIndexOf(":");
		if (colon >= 0) {
			hostname = hostPort.slice(0, colon).toLowerCase();
			port = hostPort.slice(colon + 1);
			if (!/^\d{1,5}$/.test(port)) return null;
		} else {
			hostname = hostPort.toLowerCase();
		}
	}
	if (!hostname) return null;
	if (port) {
		const portNum = Number(port);
		if (portNum < 1 || portNum > 65535) return null;
		if ((protocol === "http:" && portNum === 80) || (protocol === "https:" && portNum === 443)) port = "";
	}
	const origin = `${protocol}//${hostname}${port ? `:${port}` : ""}`;
	return { protocol, hasAuth, hostname, port, origin, pathname, href: text };
}

/**
 * 提取网址的源（protocol + host，小写）。解析失败返回空字符串。
 * @param {string} raw 网址
 * @returns {string} 如 https://api.example.com 或 http://127.0.0.1:8080
 */
export function originOf(raw) {
	return parseHttpUrl(raw)?.origin ?? "";
}

/** 判断四个 IPv4 字节是否属于环回、内网、链路本地、保留或组播地址 */
function isPrivateIPv4(a, b) {
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 192 && b === 0) return true;
	if (a === 198 && (b === 18 || b === 19)) return true;
	return a >= 224;
}

/** 把单个 IPv4 数字段（十进制 / 0x 十六进制 / 0 开头八进制）转成非负整数 */
function parseIpNumber(part) {
	if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
	if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
	if (/^\d+$/.test(part)) return Number.parseInt(part, 10);
	return Number.NaN;
}

/** 尝试把可能是完整或混淆写法（十进制/八进制/十六进制/缩写如 127.1）的 IPv4 转成 4 个字节 */
function parseIPv4Octets(host) {
	const parts = host.split(".");
	if (parts.length < 1 || parts.length > 4) return null;
	const nums = parts.map(parseIpNumber);
	if (nums.some(n => !Number.isFinite(n) || n < 0)) return null;
	if (parts.length === 1) {
		const n = nums[0];
		if (n > 0xffffffff) return null;
		return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
	}
	for (let i = 0; i < parts.length - 1; i++) if (nums[i] > 255) return null;
	const lastMax = 256 ** (5 - parts.length) - 1;
	const last = nums[parts.length - 1];
	if (last > lastMax) return null;
	const out = [0, 0, 0, 0];
	for (let i = 0; i < parts.length - 1; i++) out[i] = nums[i];
	let rem = last;
	for (let i = 3; i >= parts.length - 1; i--) {
		out[i] = rem & 0xff;
		rem = Math.floor(rem / 256);
	}
	return out;
}

/** 判断主机名是否指向本机、局域网或保留地址（防第三方中转 SSRF） */
export function isPrivateHost(hostname) {
	const host = String(hostname ?? "")
		.trim()
		.toLowerCase()
		.replace(/\.$/, "");
	if (!host) return true;
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".arpa")) return true;

	const octets = parseIPv4Octets(host);
	if (octets) return isPrivateIPv4(octets[0], octets[1]);

	// IPv6（带方括号）
	if (host.startsWith("[") && host.endsWith("]")) {
		const v6 = host.slice(1, -1);
		if (v6 === "::" || v6 === "::1" || /^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(v6)) return true;
		if (/^(?:fc|fd|fe[89ab]|ff)/i.test(v6)) return true;
		const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v6);
		if (mappedHex) {
			const hi = Number.parseInt(mappedHex[1], 16);
			return isPrivateIPv4((hi >> 8) & 0xff, hi & 0xff);
		}
		const mappedDot = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(v6);
		if (mappedDot) return isPrivateIPv4(Number(mappedDot[1]), Number(mappedDot[2]));
		return false;
	}
	return false;
}

/** 是否指向受 MITM 拦截的内部入口（对话接口、设置面板域、或本地图片劫持前缀） */
function isInterceptedInternalTarget(hostname, pathname) {
	if (hostname === SIRI_HOST || hostname === OAUTH_HOST) return true;
	return hostname === IMAGE_HOST && pathname.startsWith(IMAGE_PATH);
}

/**
 * 校验画图服务返回的图片下载地址是否安全（防止不可信中转诱导手机访问局域网/本机/MITM 内部入口）。
 * - 拒绝非 http(s)、含内嵌凭据、或指向 MITM 内部接口/面板的地址；
 * - 若与用户明确配置的画图服务 baseURL 同源，允许（支持用户自建局域网服务与本地测试）；
 * - 若为跨源 CDN/外链，必须为 https:// 且目标主机不能是本机或私有/内网地址。
 * @param {string} raw 图片地址
 * @param {string} [baseURL] 用户配置的画图服务前缀
 * @returns {{ok:true,url:string}|{ok:false,error:string}} 校验结果
 */
export function validateImageDownloadURL(raw, baseURL = "") {
	const parsed = parseHttpUrl(raw);
	if (!parsed) return { ok: false, error: "图片地址格式无效或协议不支持。" };
	if (parsed.hasAuth) return { ok: false, error: "图片地址不能包含用户名或密码。" };
	if (isInterceptedInternalTarget(parsed.hostname, parsed.pathname)) return { ok: false, error: "拒绝访问受拦截的内部域名。" };
	const sameOrigin = Boolean(baseURL) && parsed.origin === originOf(baseURL);
	if (!sameOrigin) {
		if (parsed.protocol !== "https:") return { ok: false, error: "外部图片地址必须使用 https。" };
		if (isPrivateHost(parsed.hostname)) return { ok: false, error: "拒绝访问内网或本机图片地址。" };
	}
	return { ok: true, url: parsed.href };
}
