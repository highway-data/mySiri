import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";
import { bundleOptions } from "./bundle-options.mjs";
import { renderLoon, renderModule, renderQuanX, renderShadowrocket, renderStash } from "./src/module.mjs";

/**
 * 构建安全定制版：
 * 1) 生成/复用本机专属的随机存储命名空间（保存在 .storage-ns，不入库），防止同一代理工具中其他脚本按固定键名串读密钥；
 * 2) 把入口打成单文件脚本（dist/）；
 * 3) 生成代理工具配置文件（优先支持自有 GitHub 仓库固定提交/标签，彻底切断上游 main 分支更新）。
 *
 * 用法示例（推荐使用固定 commit SHA 或 tag，不要追 main）：
 *   GITHUB_REPO="你的用户名/你的仓库名" GITHUB_REF="v1.7.0-custom" npm run build
 * 或直接指定：
 *   SCRIPT_BASE="https://raw.githubusercontent.com/你的用户名/你的仓库名/<commit-sha>/dist" npm run build
 */
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const NS_FILE = new URL("./.storage-ns", import.meta.url);
function resolveStorageNs() {
	if (process.env.STORAGE_NS !== undefined) return process.env.STORAGE_NS.trim();
	if (existsSync(NS_FILE)) {
		const saved = readFileSync(NS_FILE, "utf8").trim();
		if (/^[A-Za-z0-9]{8,32}$/.test(saved)) return saved;
	}
	const generated = `SL${randomBytes(6).toString("hex")}`;
	writeFileSync(NS_FILE, `${generated}\n`, "utf8");
	return generated;
}

const storageNs = resolveStorageNs();
const githubRepo = (process.env.GITHUB_REPO ?? "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
const githubRef = (process.env.GITHUB_REF ?? "").trim() || "main";
const scriptBase = (process.env.SCRIPT_BASE ?? "").trim() || (githubRepo ? `https://raw.githubusercontent.com/${githubRepo}/${githubRef}/dist` : "");
const homepage = (process.env.HOMEPAGE ?? "").trim() || (githubRepo ? `https://github.com/${githubRepo}` : "");

const mobile = process.argv.includes("--shadowrocket");
const entryPoints = { ...bundleOptions.entryPoints };
if (mobile) delete entryPoints["SiriLLM.panel"];
mkdirSync("dist", { recursive: true });
await build({
	...bundleOptions,
	entryPoints,
	define: {
		...bundleOptions.define,
		__SIRI_LLM_VERSION__: JSON.stringify(`${version}-hardened`),
		__SIRI_LLM_STORAGE_NS__: JSON.stringify(storageNs),
	},
	logLevel: "info",
});

const pad = n => String(n).padStart(2, "0");
const now = new Date();
const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
const options = { version: `${version}-hardened`, date, scriptBase, homepage };
const files = {
	"Siri.LLM.sgmodule": renderModule(options),
	"Siri.LLM.lpx": renderLoon(options),
	"Siri.LLM.quanx.conf": renderQuanX(options),
	"Siri.LLM.stoverride": renderStash(options),
	"Siri.LLM.shadowrocket.sgmodule": renderShadowrocket({ ...options, name: "Siri 大模型（安全定制版）" }),
};
const targets = mobile ? ["Siri.LLM.shadowrocket.sgmodule"] : Object.keys(files);
for (const file of targets) writeFileSync(file, files[file]);
console.log(`构建完成：${version}-hardened`);
console.log(storageNs ? "已启用存储命名空间" : "未启用存储命名空间");
console.log(`配置文件：${targets.join("、")}`);
console.log(`脚本路径：${scriptBase ? `${scriptBase}/…` : "相对文件名（请设置 GITHUB_REPO 与 GITHUB_REF 重新生成远端固定链接）"}`);
