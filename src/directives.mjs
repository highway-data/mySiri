// 口令只改当前提问。先匹配完整长词，只去掉明确的调度词，保留写、查、分析等任务动词。
const SEP = "[，、：；。,:;\\s]*";
const prefix = words => new RegExp("^(?:" + words + ")(?:一下|吧)?" + SEP, "i");
const pass = prefix("原版千问|交给千问|切回千问|走千问|退回千问|用千问问");
const aliases = {
	openai: ["ChatGPT", "GPT", "OpenAI"], claude: ["Claude"], gemini: ["Gemini"],
	grok: ["Grok"], deepseek: ["DeepSeek", "深度求索"], main: ["主模型", "默认模型"],
};
const provider = new RegExp("^(?:用|让|叫|问|请|切到|切换到|切换)\\s*(" + Object.values(aliases).flat().join("|") + ")(?![a-z0-9_-])\\s*(?:帮我|给我)?(?:问问|问一下|问下|问)?" + SEP, "i");
const rules = [
	["effort", "max", "最高思考", prefix("最高等级思考|最高思考")],
	["effort", "xhigh", "极高思考", prefix("极限思考|极高思考")],
	["effort", "high", "深度思考", prefix("深度思考|认真思考|详细思考")],
	["effort", "medium", "中等思考", prefix("仔细想想|中等思考")],
	["effort", "low", "快速回答", prefix("快速回答|简单回答|简短回答|快点回答")],
	["webSearch", false, "本次不联网", prefix("不要联网|不用联网|不联网|关闭联网")],
	["webSearch", true, "临时联网", prefix("(?:上网|联网)(?:搜索|查询|查查|查|搜)?|(?:查一下|搜一下|查查)(?=最新)")],
];
const meta = new RegExp("^(?:是什么|是什么意思|怎么用|怎么开|好用吗|怎么样|的意思)[？?。.\\s]*$");
const question = text => text && !meta.test(text) && !/^[\s.,!?]+$/.test(text);

export function parseVoiceDirective(raw) {
	const original = String(raw ?? "").trim();
	let rest = original.replace(new RegExp("^这次" + SEP), "");
	const matched = pass.exec(rest);
	if (matched && question(rest.slice(matched[0].length))) return { matched: true, passthrough: true, cleaned: rest.slice(matched[0].length).trim(), labels: ["切回千问"] };
	const result = {};
	const labels = [];
	for (let i = 0; i < 3; i++) {
		const text = i ? rest.replace(new RegExp("^(?:并且|并|再|然后|同时)" + SEP), "") : rest;
		const use = !result.provider && provider.exec(text);
		if (use && question(text.slice(use[0].length))) {
			result.provider = Object.keys(aliases).find(key => aliases[key].some(name => name.toLowerCase() === use[1].toLowerCase()));
			labels.push(aliases[result.provider][0]);
			rest = text.slice(use[0].length).trim();
			continue;
		}
		const rule = rules.find(([field, , , pattern]) => !(field in result) && pattern.test(text));
		if (!rule) break;
		const [field, value, label, pattern] = rule;
		const next = text.replace(pattern, "").trim();
		if (!question(next)) break;
		result[field] = value;
		labels.push(label);
		rest = next;
	}
	// 「深度分析」本身也是任务要求，不能把「分析」删掉。
	if (!result.effort && rest.startsWith("深度分析") && question(rest.slice(4))) {
		result.effort = "high";
		labels.push("深度思考");
	}
	if (result.provider && result.webSearch === undefined && new RegExp("^(?:查一下|查查|查询|查|搜索)(?!错|重|字典|看代码)").test(rest)) {
		result.webSearch = true;
		labels.push("临时联网");
	}
	return { matched: labels.length > 0, ...result, cleaned: labels.length ? rest : original, labels };
}
