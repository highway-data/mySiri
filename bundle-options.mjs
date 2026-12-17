import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// 仅在脚本包内去掉模块安装说明，样式用短引用复用重复片段。
// 不改变页面内容、不下载资源。构建时逐字符核对还原值。
function unpackStyle(data) {
	let out = "";
	for (let i = 0; i < data.length; i++) {
		if (data[i] !== "~") out += data[i];
		else {
			const distance = (data.charCodeAt(++i) - 33) * 94 + data.charCodeAt(++i) - 33;
			const length = data.charCodeAt(++i) - 33;
			const start = out.length - distance;
			out += distance ? out.slice(start, start + length) : "~";
		}
	}
	return out;
}

function packStyle(style) {
	let data = "";
	for (let i = 0; i < style.length;) {
		const prefix = style.slice(i, i + 5);
		let distance = 0, length = 4;
		for (let pos = i - 5; pos >= 0;) {
			pos = style.lastIndexOf(prefix, pos);
			if (pos < 0 || i - pos >= 94 * 94) break;
			let n = prefix.length;
			while (n < 93 && n < i - pos && i + n < style.length && style[i + n] === style[pos + n]) n++;
			if (n > length) [length, distance] = [n, i - pos];
			pos--;
		}
		if (distance) {
			data += "~" + String.fromCharCode(33 + Math.floor(distance / 94), 33 + distance % 94, 33 + length);
			i += length;
		} else data += style[i++] === "~" ? "~!!!" : style[i - 1];
	}
	if (unpackStyle(data) !== style) throw new Error("样式还原校验失败");
	return data;
}

const panelAssets = {
	name: "panel-assets",
	setup(build) {
		build.onLoad({ filter: /\/src\/arguments\.mjs$/ }, async () => {
			const { ARGUMENTS } = await import("./src/arguments.mjs");
			return { contents: "export const ARGUMENTS=" + JSON.stringify(ARGUMENTS.map(({ name, value }) => ({ name, value }))) };
		});
		build.onLoad({ filter: /\/src\/web-style\.mjs$/ }, async () => {
			const { STYLE } = await import("./src/web-style.mjs");
			return { contents: "export const STYLE=(" + unpackStyle.toString() + ")(" + JSON.stringify(packStyle(STYLE)) + ")" };
		});
	},
};

/**
 * esbuild 打包选项。build.mjs 和测试共用，保证测试跑的就是最终发布的那份代码。
 * 输出到 dist/，每个入口一个文件：SiriLLM.request.js、SiriLLM.account.js、SiriLLM.image.js、SiriLLM.panel.js、SiriLLM.web.js。
 */
export const bundleOptions = {
	plugins: [panelAssets],
	entryPoints: {
		"SiriLLM.request": "src/request.entry.mjs",
		"SiriLLM.account": "src/account.entry.mjs",
		"SiriLLM.image": "src/image.entry.mjs",
		"SiriLLM.panel": "src/panel.entry.mjs",
		"SiriLLM.web": "src/web.entry.mjs",
	},
	outdir: "dist",
	bundle: true,
	// Surge 把脚本当普通脚本执行（不是 ES 模块），所以打成自执行函数
	format: "iife",
	// 取 util 的通用入口，不会带进 Node 专用的 node-fetch
	platform: "browser",
	target: "es2022",
	minify: true,
	legalComments: "none",
	// 固定严格模式，产物不随上级目录里的 tsconfig 变
	tsconfigRaw: { compilerOptions: { alwaysStrict: true } },
	// 设置面板的「关于」里显示版本号（src/web-api.mjs 里读它）；STORAGE_NS 隔离本地存储键名（src/storage-keys.mjs）
	define: {
		__SIRI_LLM_VERSION__: JSON.stringify(version),
		__SIRI_LLM_STORAGE_NS__: JSON.stringify(process.env.STORAGE_NS ?? ""),
	},
};
