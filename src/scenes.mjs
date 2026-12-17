import { resolveConfig, resolveFallbackConfig, withProviderOverride } from "./config.mjs";
import { DEFAULT_PROVIDER, PROVIDER_REASONING, resolveProviderName } from "./providers.mjs";

// 场景只保存覆盖值。沿用旧 Vision / Compose 字段，兼容已经配置好的手机。
export const SCENES = {
	Daily: "日常对话", Search: "联网搜索", Deep: "深度分析", Vision: "视觉智能",
	Compose: "写作工具", Translate: "翻译", Summary: "长文总结", Draw: "绘图",
};
export const SCENE_FIELDS = ["Provider", "Model", "Effort", "Search", "Timeout", "MaxTokens", "Prompt", "Failure"];
export const MODE_DEFAULTS = { QuickMode: "balanced", NativeUntil: "", TagStyle: "standard", AutoScenes: "1", KeepPhotos: "1", KeepContext: "1" };
export const isNative = (args, now = Date.now()) => args.QuickMode === "native" || Number(args.NativeUntil) > now;

const realtime = new RegExp("新闻|实时|最新|今日|今天.*(?:价|天气|气温|比赛|消息|行情)|天气|预报|油价|金价|股价|汇率|路况|热搜|比分|刚刚发布|近期|最近.*(?:趋势|进展|发生|动态)|(?:查|搜)一下|网上查|上网|联网查", "i");
const tasks = [
	["Translate", new RegExp("翻译|译成|译为|翻成|翻为|怎么用.{1,5}说")],
	["Summary", new RegExp("总结|概括|提炼|归纳|生成摘要|写.{0,3}摘要")],
	["Draw", new RegExp("^(?:请|帮我|给我|麻烦你|我想让你|再)*(?:画(?:一|个|张|幅|只|出|图)|(?:生成|绘制|创作).{0,6}(?:图片|图像|插画|张图|海报))")],
	["Compose", new RegExp("^(?:请|帮我|给我|麻烦你|我想让你)*(?:写|起草|草拟|撰写|改写|润色|校对|扩写|缩写|拟一)")],
	["Deep", new RegExp("深入分析|深度分析|分析一下|分析这|分析下|对比.{0,20}(?:方案|优劣)|权衡|优缺点|利弊|详细论证")],
];
export function classifyScene(feature, text, directive, auto = true) {
	if (feature === "compose") return "Compose";
	if (feature === "vision") return "Vision";
	if (auto) {
		const task = tasks.find(([, pattern]) => pattern.test(text));
		if (task) return task[0];
	}
	if (["high", "xhigh", "max"].includes(directive?.effort)) return "Deep";
	if (directive?.webSearch === true || (auto && realtime.test(text) && directive?.webSearch !== false)) return "Search";
	return "Daily";
}

export const hasOverrides = (args, id) => SCENE_FIELDS.some(field => args[id + field]);
const choices = (provider, model, search) => {
	let options = PROVIDER_REASONING[provider]?.options ?? [];
	if (provider === "gemini" && search) {
		if (/^(models\/)?gemini-3/i.test(model)) options = ["auto", "low", "medium", "high"];
		else options = ["auto"];
	}
	return options;
};

// cfg 包含密钥，只能在脚本侧使用。语音覆盖 > 快捷模式 > 场景 > 默认配置。
export function sceneConfig(args, id, { directive, text = "", feature = "chat" } = {}) {
	const value = field => args[id + field] || "";
	const main = resolveProviderName(args.Provider || DEFAULT_PROVIDER);
	const configured = resolveProviderName(value("Provider") || main);
	const provider = directive?.provider === "main" ? main : directive?.provider || configured;
	if (!provider) return { ok: false, error: "场景服务商无效，请重新选择。" };
	const model = provider === configured && directive?.provider !== "main" ? value("Model") : "";
	const next = withProviderOverride(args, provider, model);
	const globalPolicy = feature === "chat" && id !== "Compose" && args.WebSearch === "1" ? "enabled" : "off";
	const inherited = id === "Search" && args.DailySearch ? args.DailySearch : globalPolicy;
	const policy = directive?.webSearch === undefined ? value("Search") || inherited : directive.webSearch ? "force" : "off";
	const search = policy === "force" || policy === "enabled" || (policy === "auto" && (id === "Search" || realtime.test(text)));
	next.WebSearch = search ? "1" : "0";
	const mode = args.QuickMode;
	const preferred = value("Effort") || args.ReasoningEffort || (provider === "openai" ? args.OpenAIReasoningEffort : "");
	const quick = mode === "fast" ? "low" : mode === "pro" && !["xhigh", "max"].includes(preferred) ? "high" : "";
	const effort = directive?.effort || quick || preferred;
	const base = resolveConfig(next);
	if (!base.ok) return base;
	const options = choices(provider, base.model, search);
	if (value("Effort") && !directive?.effort && !quick && !directive?.provider && !options.includes(value("Effort"))) return { ...base, ok: false, error: "该服务商或接口不支持所选思考等级，请改为跟随默认。" };
	let chosen = options.includes(effort) ? effort : "";
	if (!chosen && options.includes("high") && ["max", "xhigh"].includes(effort)) chosen = "high";
	if (!chosen && effort && provider === "deepseek") chosen = "off";
	next.ReasoningEffort = chosen;
	next.Timeout = value("Timeout") || args.Timeout;
	next.MaxTokens = value("MaxTokens") || args.MaxTokens;
	const prompt = value("Prompt");
	if (prompt) next.SystemPrompt = prompt;
	else if (id === "Compose" && feature === "chat" && hasOverrides(args, id)) next.SystemPrompt = base.composePrompt;
	const cfg = resolveConfig(next);
	if (policy === "force" && !cfg.serverTools?.length) return { ...cfg, search, ok: false, error: "所选模型没有可用的联网工具，无法强制联网。" };
	const effortSent = cfg.body?.reasoning?.effort || cfg.body?.reasoning_effort || cfg.body?.generationConfig?.thinkingConfig?.thinkingLevel?.toLowerCase()
		|| (cfg.body?.thinking?.type === "enabled" ? chosen || "on" : cfg.body?.thinking?.type === "disabled" ? "off" : "");
	return { ...cfg, scene: id, search, forceSearch: policy === "force", effort: effortSent, failure: value("Failure") };
}

export function sceneFallback(args, cfg) {
	if (!cfg.ok || cfg.failure === "stop" || cfg.forceSearch) return null;
	const fallback = resolveFallbackConfig(args);
	if (!fallback?.ok) return null;
	if (fallback.kind === "qianwen") return fallback;
	if (fallback.provider === cfg.provider && fallback.model === cfg.model) return null;
	return { ...fallback, scene: cfg.scene, system: cfg.system, composePrompt: cfg.composePrompt, visionPrompt: cfg.visionPrompt,
		maxTokens: cfg.maxTokens, effort: fallback.body?.reasoning?.effort || fallback.body?.reasoning_effort || "" };
}
