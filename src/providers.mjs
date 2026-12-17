import { customProviderId, parseProviderId } from "./custom.mjs";

/** DeepSeek 的联网搜索和读链接：由服务商自己执行，请求里只要声明（见 docs/DEVELOPMENT.md） */
export const DEEPSEEK_WEB_TOOLS = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }];

/** OpenAI 思考等级选项：low/medium/high/xhigh/max 对应 gpt-6.3-astra 的五档推理强度；auto 表示不传，由模型自行决定 */
export const OPENAI_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "auto"];
export const DEFAULT_OPENAI_REASONING_EFFORT = "low";

/** 是否为 GPT-6.3 Astra 系列（含 gpt-6.3-astra-fast），官方推荐走 Responses API */
export const isAstraModel = model => /^gpt-6\.3-astra(?:$|[-.])/i.test(String(model ?? "").trim());

/**
 * 内置服务商表。想再兼容一家，在这里加一行即可（OpenAI 兼容的也可以直接用 relay）。
 *
 * - format "openai"：OpenAI 兼容接口（/chat/completions），绝大多数服务商都是这种
 * - format "anthropic"：Claude 的 Messages 接口（/messages）
 * - arg：模块参数的前缀，如 Grok → GrokKey / GrokModel
 * - vision：模型能否看图。为 false 时，图片会先被换成一句文字说明，避免模型瞎编
 * - textOnly：能看图的服务商里，个别不能看图的型号（模型名匹配就当不能识图）
 * - body：对话请求里固定带的额外参数，参数是模型名，返回 {} 表示不带
 * - serverTools：服务商自己执行的工具（联网搜索之类），参数是模型名，返回要放进 tools 的数组；用户打开 WebSearch 才会带上
 * - site：响应里 continue_url 指向的网页（继续对话的入口）
 * - maxTokensField：设置「最多生成多少 token」时用的字段名，默认 max_tokens
 * - image：这家有画图接口，一般是 OpenAI 风格的 /images/generations（Gemini 例外，走原生接口，见 image.mjs）。
 *   model 是默认模型名，body(model) 返回各家需要额外带的参数。画图和对话共用同一家的密钥
 * - thirdParty：第三方中转（不是官方服务）。Claude 格式时认证头两种都带，见 llm.mjs 的 authHeaders
 *
 * 除了这里的内置服务商，还可以在设置面板里添加自定义服务商（见 custom.mjs），Provider 填 custom:<编号>。
 */
export const PROVIDERS = {
	grok: {
		label: "Grok",
		arg: "Grok",
		format: "openai",
		baseURL: "https://api.x.ai/v1",
		model: "grok-4.7",
		vision: true,
		// 默认强度 high 很慢（官方示例 15 到 47 秒，low 只要 2 到 9 秒）；grok-4.3 到 4.7 都认 reasoning_effort
		body: model => (/^grok-4\.[3-7]$/i.test(model) ? { reasoning_effort: "low" } : {}),
		site: "https://grok.com",
		// max_tokens 已弃用；max_completion_tokens 只限可见的回答，不把推理算进去
		maxTokensField: "max_completion_tokens",
		image: { model: "grok-imagine-image-2.0" },
	},
	claude: { label: "Claude", arg: "Claude", format: "anthropic", baseURL: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5", vision: true, site: "https://claude.ai" },
	openai: {
		label: "ChatGPT",
		arg: "OpenAI",
		format: "openai",
		// gpt-6.3-astra 系列官方推荐走 Responses 接口（/v1/responses，store: false，原生支持推理强度与工具调用）
		formatFor: model => (isAstraModel(model) ? "responses" : "openai"),
		baseURL: "https://api.openai.com/v1",
		model: "gpt-6.3-astra",
		vision: true,
		// gpt-6.3-astra 默认 low（Siri 响应快、不易超时），可由 OpenAIReasoningEffort 切换 low/medium/high/xhigh/max/auto；
		// 旧模型 gpt-6-luna 未显式选档时保持 reasoning_effort: none（兼容画图工具）；其他模型仅在显式指定思考等级时传 reasoning_effort
		body: (model, effort = "") => {
			const level = String(effort ?? "")
				.trim()
				.toLowerCase();
			if (isAstraModel(model)) {
				if (level === "auto") return {};
				return { reasoning: { effort: level || DEFAULT_OPENAI_REASONING_EFFORT } };
			}
			if (level && level !== "auto") return { reasoning_effort: level };
			return /^gpt-6-luna$/i.test(model) ? { reasoning_effort: "none" } : {};
		},
		site: "https://chatgpt.com",
		maxTokensField: "max_completion_tokens",
		// gpt-image 系列默认返回很大的 PNG，改成 JPEG 才放得进 Surge 的本地存储
		image: { model: "gpt-image-2.6-flare", body: model => (model.startsWith("gpt-image") ? { output_format: "jpeg" } : {}) },
	},
	gemini: {
		label: "Gemini",
		arg: "Gemini",
		format: "openai",
		baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
		model: "gemini-3.5-flash-lite",
		vision: true,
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
		// 默认开思考，而带工具的请求要回传全部历史思考内容，否则 400；关掉思考，和原来的 deepseek-chat 一样
		body: () => ({ thinking: { type: "disabled" } }),
		// 官方文档只列了 deepseek-flash；关思考时是普通联网搜索，回答带引用
		serverTools: model => (/^deepseek-flash$/i.test(model) ? DEEPSEEK_WEB_TOOLS : []),
		site: "https://chat.deepseek.com",
	},
	// 地址、格式、模型名都由用户在模块参数里填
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
