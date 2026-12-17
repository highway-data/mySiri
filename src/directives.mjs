/**
 * 语音口令快捷调度（仅用于 Siri 对话，不影响写作工具与视觉智能）。
 * 允许用户在提问开头用自然口语临时改变本次请求的行为，无需打开设置面板：
 * - 「用千问问 / 原版千问 / 交给千问 …」→ 本次直接放行给千问
 * - 「深度思考 / 认真思考 / 仔细想想 / 深度分析 …」→ 本次临时切到高思考等级（high）
 * - 「快速回答 / 简单回答 / 简短回答 …」→ 本次临时切到低思考等级（low）
 * - 「上网查 / 联网查 / 联网搜索 / 搜一下最新 …」→ 本次临时开启联网搜索
 * - 「用 GPT / ChatGPT / Claude / Gemini / Grok / DeepSeek …」→ 本次临时切换服务商
 *
 * 规则：只在去掉口令后仍有实际问题内容时触发（如「深度思考是什么」不会误触发）。
 * 所有中文正则片段由字符串拼接，保证 esbuild 打包后产物为纯 ASCII。
 */

const SEP = `[${["，", "、", "：", "；", "。", ",", ":", ";", "\\s"].join("")}]*`;

const PASSTHROUGH_RE = new RegExp(
	`^(?:${["原版千问", "交给千问", "切回千问", "走千问", "退回千问"].join("|")})(?:${["一下", "下", "吧"].join("|")})?${SEP}`,
	"i",
);

const HIGH_THINK_RE = new RegExp(
	`^(?:${["深度思考", "认真思考", "仔细想想", "深度分析", "详细思考"].join("|")})(?:${["一下", "下", "吧"].join("|")})?${SEP}`,
	"i",
);

const LOW_THINK_RE = new RegExp(
	`^(?:${["快速回答", "简单回答", "简短回答", "快点回答"].join("|")})(?:${["一下", "下", "吧"].join("|")})?${SEP}`,
	"i",
);

const SEARCH_RE = new RegExp(
	`^(?:${["上网查", "上网搜", "联网查", "联网搜", "联网搜索", "查一下最新", "搜一下最新", "查查最新"].join("|")})(?:${["一下", "下", "吧"].join("|")})?${SEP}`,
	"i",
);

const PROVIDER_PATTERNS = [
	["openai", ["chatgpt", "gpt", "openai"]],
	["claude", ["claude"]],
	["gemini", ["gemini"]],
	["grok", ["grok"]],
	["deepseek", ["deepseek", "深度求索"]],
];

const PROVIDER_RE = new RegExp(
	`^(?:${["用", "让", "叫", "问", "请", "切到", "切换"].join("|")})\\s*(${PROVIDER_PATTERNS.flatMap(([, names]) => names).join("|")})\\s*(?:${["帮我", "给我", "来", "去"].join("|")})?(?:${["问问", "问一下", "问下", "问", "写", "答", "回答", "查一下", "查", "分析", "说", "看"].join("|")})?${SEP}`,
	"i",
);

const PROVIDER_LABELS = { openai: "ChatGPT", claude: "Claude", gemini: "Gemini", grok: "Grok", deepseek: "DeepSeek" };

function matchProviderAlias(raw) {
	const text = raw.toLowerCase();
	for (const [id, names] of PROVIDER_PATTERNS) {
		if (names.includes(text)) return id;
	}
	return null;
}

/** 去掉口令后是否还有有意义的剩余提问（避免把「深度思考是什么」误切掉） */
const hasRemainingQuestion = rest => {
	const trimmed = rest.trim();
	if (!trimmed) return false;
	const meta = new RegExp(`^(?:${["是什么", "是什么意思", "怎么用", "怎么开", "好用吗", "怎么样"].join("|")})[${["？", "?", "。", ".", "\\s"].join("")}]*$`);
	return !meta.test(trimmed);
};

/**
 * 解析一条用户语音文本开头的快捷口令（最多连续识别 2 个组合口令，如「用 Claude 深度思考一下……」）。
 * @param {string} raw 已经去掉「嘿 Siri 问千问」的用户原文
 * @returns {{matched:boolean,passthrough?:boolean,provider?:string,effort?:string,webSearch?:boolean,cleaned:string,labels:string[]}}
 */
export function parseVoiceDirective(raw) {
	const original = String(raw ?? "").trim();
	if (!original) return { matched: false, cleaned: original, labels: [] };

	const pass = PASSTHROUGH_RE.exec(original);
	if (pass && hasRemainingQuestion(original.slice(pass[0].length))) {
		return { matched: true, passthrough: true, cleaned: original.slice(pass[0].length).trim(), labels: ["切回千问"] };
	}

	let rest = original;
	let provider;
	let effort;
	let webSearch = false;
	const labels = [];

	for (let step = 0; step < 2; step++) {
		let consumed = false;
		if (!provider) {
			const m = PROVIDER_RE.exec(rest);
			if (m && hasRemainingQuestion(rest.slice(m[0].length))) {
				const id = matchProviderAlias(m[1]);
				if (id) {
					provider = id;
					labels.push(PROVIDER_LABELS[id]);
					rest = rest.slice(m[0].length).trim();
					consumed = true;
				}
			}
		}
		if (!consumed && !effort) {
			const hi = HIGH_THINK_RE.exec(rest);
			if (hi && hasRemainingQuestion(rest.slice(hi[0].length))) {
				effort = "high";
				labels.push("深度思考");
				rest = rest.slice(hi[0].length).trim();
				consumed = true;
			} else {
				const lo = LOW_THINK_RE.exec(rest);
				if (lo && hasRemainingQuestion(rest.slice(lo[0].length))) {
					effort = "low";
					labels.push("快速回答");
					rest = rest.slice(lo[0].length).trim();
					consumed = true;
				}
			}
		}
		if (!consumed && !webSearch) {
			const s = SEARCH_RE.exec(rest);
			if (s && hasRemainingQuestion(rest.slice(s[0].length))) {
				webSearch = true;
				labels.push("临时联网");
				rest = rest.slice(s[0].length).trim();
				consumed = true;
			}
		}
		if (!consumed) break;
	}

	if (labels.length === 0) return { matched: false, cleaned: original, labels };
	return {
		matched: true,
		...(provider && { provider }),
		...(effort && { effort }),
		...(webSearch && { webSearch: true }),
		cleaned: rest,
		labels,
	};
}
