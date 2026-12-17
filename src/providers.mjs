import { customProviderId, parseProviderId } from "./custom.mjs";

/** DeepSeek 的联网搜索和读链接：由服务商自己执行，请求里只要声明（见 docs/DEVELOPMENT.md） */
export const DEEPSEEK_WEB_TOOLS = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }];
/** OpenAI / Grok Responses API 原生联网搜索工具 */
export const RESPONSES_WEB_TOOLS = [{ type: "web_search" }];
/** Claude Messages API 原生联网搜索工具 */
export const CLAUDE_WEB_TOOLS = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];
/** Gemini 原生 Google Search Grounding 工具 */
export const GEMINI_WEB_TOOLS = [{ google_search: {} }];

/** 跨服务商统一的思考等级取值集合 */
export const REASONING_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max", "auto"];
/** 向后兼容旧常量名 */
export const OPENAI_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "auto"];
export const DEFAULT_OPENAI_REASONING_EFFORT = "low";

/** Claude 各档思考等级对应的 budget_tokens */
const CLAUDE_THINKING_BUDGET = { low: 2048, medium: 6144, high: 12000, xhigh: 12000, max: 12000 };

/** 是否为 GPT-6.3 Astra 系列（含 gpt-6.3-astra-fast），官方推荐走 Responses API */
export const isAstraModel = model => /^gpt-6\.3-astra(?:$|[-.])/i.test(String(model ?? "").trim());

/** 各内置服务商支持的思考等级（用于面板下拉选项） */
export const PROVIDER_REASONING = {
	openai: { default: "low", options: ["low", "medium", "high", "xhigh", "max", "auto"] },
	grok: { default: "low", options: ["low", "medium", "high", "auto"] },
	claude: { default: "auto", options: ["auto", "off", "low", "medium", "high"] },
	gemini: { default: "auto", options: ["auto", "off", "low", "medium", "high", "xhigh"] },
	deepseek: { default: "off", options: ["off", "high", "auto"] },
};

const normEffort = value => String(value ?? "").trim().toLowerCase();

/**
 * 内置服务商表。想再兼容一家，在这里加一行即可（OpenAI 兼容的也可以直接用 relay）。
 *
 * - format / formatFor：接口格式（openai / responses / anthropic / gemini）
 * - body(model, effort, webSearch)：请求体额外参数（如思考等级）
 * - serverTools(model)：开启 WebSearch 时附带的服务端联网工具
 * - searchBlocksImage：开启联网搜索时是否需要禁用画图工具（DeepSeek 与 Gemini 原生联网不可与客户端函数工具混用）
 */
export const PROVIDERS = {
	grok: {
		label: "Grok",
		arg: "Grok",
		format: "openai",
		formatFor: (_, webSearch) => (webSearch ? "responses" : "openai"),
		baseURL: "https://api.x.ai/v1",
		model: "grok-4.7",
		vision: true,
		body: (model, effort = "", webSearch = false) => {
			const level = normEffort(effort);
			const mapped = level === "xhigh" || level === "max" ? "high" : level === "off" ? "" : level;
			if (webSearch) {
				if (mapped && mapped !== "auto") return { reasoning: { effort: mapped } };
				return /^grok-4\.[3-7]$/i.test(model) && mapped !== "auto" ? { reasoning: { effort: "low" } } : {};
			}
			if (mapped && mapped !== "auto") return { reasoning_effort: mapped };
			return /^grok-4\.[3-7]$/i.test(model) && mapped !== "auto" ? { reasoning_effort: "low" } : {};
		},
		serverTools: () => RESPONSES_WEB_TOOLS,
		searchNote: "使用 xAI 原生联网搜索（Responses API），可与画图同时开启。",
		site: "https://grok.com",
		maxTokensField: "max_completion_tokens",
		image: { model: "grok-imagine-image-2.0" },
	},
	claude: {
		label: "Claude",
		arg: "Claude",
		format: "anthropic",
		baseURL: "https://api.anthropic.com/v1",
		model: "claude-sonnet-5-5",
		vision: true,
		body: (_, effort = "") => {
			const level = normEffort(effort);
			if (!level || level === "auto") return {};
			if (level === "off") return { thinking: { type: "disabled" } };
			const budget = CLAUDE_THINKING_BUDGET[level];
			return budget ? { thinking: { type: "enabled", budget_tokens: budget } } : {};
		},
		serverTools: () => CLAUDE_WEB_TOOLS,
		searchNote: "使用 Claude 原生联网搜索，回答附来源引用卡片，可与画图同时开启。",
		site: "https://claude.ai",
	},
	openai: {
		label: "ChatGPT",
		arg: "OpenAI",
		format: "openai",
		// gpt-6.3-astra 系列及开启联网搜索时均走 OpenAI 官方 Responses API（store: false，原生支持推理强度、联网和工具调用）
		formatFor: (model, webSearch) => (isAstraModel(model) || webSearch ? "responses" : "openai"),
		baseURL: "https://api.openai.com/v1",
		model: "gpt-6.3-astra",
		vision: true,
		body: (model, effort = "", webSearch = false) => {
			const level = normEffort(effort);
			const responses = isAstraModel(model) || webSearch;
			if (responses) {
				if (level === "auto") return {};
				if (level === "off") return isAstraModel(model) ? { reasoning: { effort: "low" } } : {};
				return { reasoning: { effort: level || (isAstraModel(model) ? DEFAULT_OPENAI_REASONING_EFFORT : "") } };
			}
			if (level && level !== "auto") return { reasoning_effort: level === "off" ? "none" : level };
			return /^gpt-6-luna$/i.test(model) ? { reasoning_effort: "none" } : {};
		},
		serverTools: () => RESPONSES_WEB_TOOLS,
		searchNote: "使用 OpenAI 原生联网搜索（Responses API），附来源卡片且可与画图同时开启。",
		site: "https://chatgpt.com",
		maxTokensField: "max_completion_tokens",
		image: { model: "gpt-image-2.6-flare", body: model => (model.startsWith("gpt-image") ? { output_format: "jpeg" } : {}) },
	},
	gemini: {
		label: "Gemini",
		arg: "Gemini",
		format: "openai",
		formatFor: (_, webSearch) => (webSearch ? "gemini" : "openai"),
		baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
		model: "gemini-3.5-flash-lite",
		vision: true,
		body: (model, effort = "", webSearch = false) => {
			const level = normEffort(effort);
			if (webSearch) {
				if (!/^(models\/)?gemini-3/i.test(model) || !["low", "medium", "high"].includes(level)) return {};
				return { generationConfig: { thinkingConfig: { thinkingLevel: level.toUpperCase() } } };
			}
			if (!level || level === "auto") return {};
			if (level === "off") return { reasoning_effort: "none" };
			return { reasoning_effort: level === "max" ? "high" : level };
		},
		serverTools: () => GEMINI_WEB_TOOLS,
		searchBlocksImage: true,
		searchNote: "使用 Google Search 原生联网搜索，附来源卡片；开启时不能画图。",
		site: "https://gemini.google.com",
		image: { model: "gemini-nano-banana-3" },
	},
	deepseek: {
		label: "DeepSeek",
		arg: "DeepSeek",
		format: "openai",
		baseURL: "https://api.deepseek.com/v1",
		model: "deepseek-flash",
		vision: true,
		textOnly: /^deepseek-v4-pro/i,
		body: (_, effort = "") => {
			const level = normEffort(effort);
			if (level === "auto") return {};
			if (["low", "medium", "high", "xhigh", "max"].includes(level)) return { thinking: { type: "enabled" } };
			return { thinking: { type: "disabled" } };
		},
		serverTools: model => (/^deepseek-flash$/i.test(model) ? DEEPSEEK_WEB_TOOLS : []),
		searchBlocksImage: true,
		searchNote: "只有 deepseek-flash 支持，开启时不能画图。",
		site: "https://chat.deepseek.com",
	},
	relay: { label: "中转", arg: "Relay", format: "openai", baseURL: "", model: "", vision: true, site: "", image: { model: "" }, thirdParty: true },
};

/** 没填 Provider 时用哪一家 */
export const DEFAULT_PROVIDER = "grok";

/** 常见的别名 */
const ALIASES = { xai: "grok", anthropic: "claude", gpt: "openai", chatgpt: "openai", google: "gemini", custom: "relay", 中转: "relay" };

/**
 * 把用户填的服务商名字规范成内置名称，或者 custom:<编号>（自定义服务商，在不在由 resolveConfig 再查）。
 * @param {string} value 用户填写的值，不区分大小写
 * @returns {string|null} 内置名称或 custom:<编号>；不认识时返回 null
 */
export function resolveProviderName(value) {
	const name = String(value ?? "")
		.trim()
		.toLowerCase();
	const custom = parseProviderId(name);
	if (custom) return customProviderId(custom);
	const resolved = Object.hasOwn(ALIASES, name) ? ALIASES[name] : name;
	return Object.hasOwn(PROVIDERS, resolved) ? resolved : null;
}
