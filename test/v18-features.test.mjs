import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { composeSystem } from "../src/compose.mjs";
import { resolveConfig, resolveFallbackConfig, resolveFeatureConfig } from "../src/config.mjs";
import { parseVoiceDirective } from "../src/directives.mjs";
import { buildRequest, extractUsage, parseResponse } from "../src/llm.mjs";
import { run as runRequest } from "../src/main.mjs";
import { detectRequest } from "../src/siri.mjs";
import { readState } from "../src/state.mjs";
import { run as runWeb } from "../src/web.mjs";
import { handleApi } from "../src/web-api.mjs";
import { argString, composeBody, fakePng, joinDeltas, parseFrames, reply, siriBody, startUpstream } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";

const trigger = async ({ args = {}, body = siriBody([{ type: "text", text: "嘿Siri你好" }]), headers = {} } = {}) => {
	surge.done.length = 0;
	setInput({ argument: argString(args), body, headers });
	await runRequest();
	const payload = surge.done.at(-1);
	if (!payload?.response) return { passed: true, payload };
	const frames = parseFrames(payload.response.body);
	return { passed: false, frames, ...joinDeltas(frames) };
};

test("#1 全服务商原生联网搜索：ChatGPT / Grok / Claude / Gemini / DeepSeek 请求格式与引用解析", () => {
	const msg = [{ role: "user", parts: [{ type: "text", text: "今天新闻" }] }];

	const oa = resolveConfig({ Provider: "openai", OpenAIKey: "k", WebSearch: "1" });
	assert.equal(oa.format, "responses");
	assert.deepEqual(oa.serverTools, [{ type: "web_search" }]);
	const oaReq = buildRequest(oa, "sys", msg, { serverTools: oa.serverTools });
	assert.equal(oaReq.url, "https://api.openai.com/v1/responses");
	assert.deepEqual(JSON.parse(oaReq.body).tools, [{ type: "web_search" }]);

	const grok = resolveConfig({ Provider: "grok", GrokKey: "k", WebSearch: "1" });
	assert.equal(grok.format, "responses");
	assert.equal(buildRequest(grok, "sys", msg, { serverTools: grok.serverTools }).url, "https://api.x.ai/v1/responses");

	const claude = resolveConfig({ Provider: "claude", ClaudeKey: "k", WebSearch: "1" });
	assert.equal(claude.format, "anthropic");
	assert.equal(claude.serverTools[0].type, "web_search_20250305");

	const gemini = resolveConfig({ Provider: "gemini", GeminiKey: "g-key", WebSearch: "1", ImageProvider: "gemini" });
	assert.equal(gemini.format, "gemini");
	assert.equal(gemini.image, null, "Gemini 原生联网不与画图混用");
	const gReq = buildRequest(gemini, "sys", msg, { serverTools: gemini.serverTools });
	assert.equal(gReq.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
	assert.equal(gReq.headers["x-goog-api-key"], "g-key");
	assert.deepEqual(JSON.parse(gReq.body).tools, [{ google_search: {} }]);

	const gParsed = parseResponse(
		200,
		JSON.stringify({
			candidates: [
				{
					content: { parts: [{ text: "最新消息" }] },
					groundingMetadata: { groundingChunks: [{ web: { uri: "https://news.example.com/1", title: "新闻来源" } }] },
				},
			],
			usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 30, totalTokenCount: 180 },
		}),
	);
	assert.equal(gParsed.text, "最新消息");
	assert.equal(gParsed.annotations[0].url_citation.url, "https://news.example.com/1");
	assert.deepEqual(gParsed.usage, { input: 100, output: 50, reasoning: 30, total: 180 });
});

test("#2 按场景分模型路由：视觉智能与写作工具可独立指定服务商与模型", async t => {
	const up = await startUpstream((req, res) => {
		if (req.url.endsWith("/messages")) return reply(res, { content: [{ type: "text", text: "写作正文\n@@@\n精简\n正式\n口语" }], usage: { input_tokens: 40, output_tokens: 60 } });
		return reply(res, { choices: [{ message: { content: "识图结果" } }], usage: { prompt_tokens: 80, completion_tokens: 20 } });
	});
	t.after(() => {
		surge.route = url => url;
		return up.close();
	});
	surge.reset();
	surge.route = url => url.replace("https://api.anthropic.com", up.url).replace("https://generativelanguage.googleapis.com", up.url);

	const args = {
		Provider: "openai",
		OpenAIKey: "sk-o",
		ClaudeKey: "sk-c",
		GeminiKey: "sk-g",
		VisionProvider: "gemini",
		VisionModel: "gemini-3.5-pro",
		ComposeProvider: "claude",
		ComposeModel: "claude-sonnet-5-5",
	};
	assert.equal(resolveFeatureConfig(args, "vision").provider, "gemini");
	assert.equal(resolveFeatureConfig(args, "vision").model, "gemini-3.5-pro");
	assert.equal(resolveFeatureConfig(args, "compose").provider, "claude");

	const comp = await trigger({ args, body: composeBody("帮我写封请假邮件") });
	assert.equal(comp.json.body, "写作正文");
	assert.equal(up.requests[0].url, "/v1/messages");

	const vis = await trigger({
		args,
		body: siriBody([{ type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(fakePng(8, 8)).toString("base64")}` } }]),
		headers: { "user-agent": "VisualIntelligence/1.0" },
	});
	assert.equal(vis.json.content, "识图结果");
	assert.equal(up.requests[1].body.model, "gemini-3.5-pro");
});

test("#3 语音口令快捷调度：放行千问、深度思考、快速回答、临时联网、临时切服务商及防误触发", async t => {
	assert.deepEqual(parseVoiceDirective("原版千问今天限行尾号"), { matched: true, passthrough: true, cleaned: "今天限行尾号", labels: ["切回千问"] });
	assert.deepEqual(parseVoiceDirective("深度思考一下量子纠缠的原理"), { matched: true, effort: "high", cleaned: "量子纠缠的原理", labels: ["深度思考"] });
	assert.deepEqual(parseVoiceDirective("快速回答地球到月球多远"), { matched: true, effort: "low", cleaned: "地球到月球多远", labels: ["快速回答"] });
	assert.deepEqual(parseVoiceDirective("上网查一下今天金价"), { matched: true, webSearch: true, cleaned: "今天金价", labels: ["临时联网"] });
	assert.deepEqual(parseVoiceDirective("用 Claude 深度思考一下如何设计分布式锁"), {
		matched: true,
		provider: "claude",
		effort: "high",
		cleaned: "如何设计分布式锁",
		labels: ["Claude", "深度思考"],
	});
	assert.equal(parseVoiceDirective("深度思考是什么").matched, false, "问概念本身不能误触发");

	const up = await startUpstream((req, res) => {
		if (req.url.endsWith("/responses")) return reply(res, { output: [{ type: "web_search_call", status: "completed" }, { type: "message", content: [{ type: "output_text", text: "高思考回答" }] }], usage: { input_tokens: 120, output_tokens: 340, output_tokens_details: { reasoning_tokens: 210 } } });
		return reply(res, { content: [{ type: "text", text: "Claude回答" }] });
	});
	t.after(() => {
		surge.route = url => url;
		return up.close();
	});
	surge.reset();
	surge.route = url => url.replace("https://api.openai.com", up.url);

	const args = { Provider: "openai", OpenAIKey: "sk-o", ReasoningEffort: "low" };
	// 口令放行给千问（不受 cleanSpeech 唤起词干扰）
	const pass = await trigger({ args, body: siriBody([{ type: "text", text: "嘿Siri问千问，原版千问明天天气" }]) });
	assert.equal(pass.passed, true);
	assert.equal(up.requests.length, 0);

	// 深度思考 + 联网搜索临时覆写
	const deep = await trigger({ args, body: siriBody([{ type: "text", text: "深度思考一下上网查今天AI新闻" }]) });
	assert.equal(deep.json.content, "高思考回答");
	assert.deepEqual(up.requests[0].body.reasoning, { effort: "high" });
	assert.deepEqual(up.requests[0].body.tools, [{ type: "web_search" }]);
});

test("#4 Token 与思考消耗统计：提取各格式 usage、累加今日/累计统计并在 clear-stats 清零", async () => {
	assert.deepEqual(extractUsage({ usage: { input_tokens: 100, output_tokens: 250, output_tokens_details: { reasoning_tokens: 180 }, total_tokens: 350 } }), {
		input: 100,
		output: 250,
		reasoning: 180,
		total: 350,
	});
	assert.deepEqual(extractUsage({ usage: { prompt_tokens: 50, completion_tokens: 90, completion_tokens_details: { reasoning_tokens: 40 } } }), {
		input: 50,
		output: 90,
		reasoning: 40,
		total: 140,
	});

	const up = await startUpstream((_, res) =>
		reply(res, {
			output: [{ type: "message", content: [{ type: "output_text", text: "回答" }] }],
			usage: { input_tokens: 200, output_tokens: 500, output_tokens_details: { reasoning_tokens: 350 }, total_tokens: 700 },
		}),
	);
	try {
		surge.reset();
		surge.route = url => url.replace("https://api.openai.com", up.url);
		await trigger({ args: { Provider: "openai", OpenAIKey: "sk-o" } });
		const state = readState();
		assert.deepEqual(state.usage, { input: 200, output: 500, reasoning: 350, total: 700 });
		assert.equal(state.today.total, 700);
		assert.equal(state.today.reasoning, 350);

		globalThis.$argument = argString({ Provider: "openai", OpenAIKey: "sk-o" });
		const view = await handleApi("state");
		assert.equal(view.stats.today.total, 700);
		assert.equal(view.stats.usage.reasoning, 350);
		assert.equal(view.history[0].usage.reasoning, 350);

		const cleared = await handleApi("clear-stats");
		assert.equal(cleared.stats.today.total, 0);
		assert.equal(cleared.stats.usage.total, 0);
	} finally {
		surge.route = url => url;
		await up.close();
	}
});

test("#5 失败自动兜底：支持退回千问或自动切换备用模型", async t => {
	const up = await startUpstream((req, res) => {
		if (req.url.endsWith("/responses")) return reply(res, { error: { message: "rate limited" } }, 429);
		return reply(res, { choices: [{ message: { content: "备用模型救场成功" } }] });
	});
	t.after(() => {
		surge.route = url => url;
		return up.close();
	});
	surge.reset();
	surge.route = url => url.replace("https://api.openai.com", up.url).replace("https://api.deepseek.com", up.url);

	// 兜底到备用模型
	const rescued = await trigger({
		args: { Provider: "openai", OpenAIKey: "sk-o", DeepSeekKey: "sk-d", FallbackProvider: "deepseek" },
	});
	assert.equal(rescued.passed, false);
	assert.equal(rescued.json.content, "备用模型救场成功");
	assert.equal(readState().last.fallback, true);
	assert.equal(readState().last.provider, "deepseek");

	// 兜底退回千问
	assert.equal(resolveFallbackConfig({ FallbackProvider: "qianwen" }).kind, "qianwen");
	const toQianwen = await trigger({
		args: { Provider: "openai", OpenAIKey: "sk-o", FallbackProvider: "qianwen" },
	});
	assert.equal(toQianwen.passed, true);
});

test("#6 统一思考等级（Claude budget 安全上限、Gemini、DeepSeek）与写作工具子模式识别", () => {
	const claudeHigh = resolveConfig({ Provider: "claude", ClaudeKey: "k", ReasoningEffort: "high", MaxTokens: "4000" });
	const claudeBody = JSON.parse(buildRequest(claudeHigh, "s", [{ role: "user", parts: [{ type: "text", text: "hi" }] }]).body);
	assert.deepEqual(claudeBody.thinking, { type: "enabled", budget_tokens: 12000 });
	assert.ok(claudeBody.max_tokens >= 14048, "开启思考时自动保证 max_tokens > budget_tokens");

	const geminiMed = resolveConfig({ Provider: "gemini", GeminiKey: "k", ReasoningEffort: "medium" });
	assert.deepEqual(geminiMed.body, { reasoning_effort: "medium" });

	const dsHigh = resolveConfig({ Provider: "deepseek", DeepSeekKey: "k", ReasoningEffort: "high" });
	assert.deepEqual(dsHigh.body, { thinking: { type: "enabled" } });

	assert.equal(detectRequest({ configuration: { response_configuration_group_id: "proofread_default" } }).composeKind, "proofread");
	assert.equal(detectRequest({ configuration: { response_configuration_group_id: "rewrite_concise" } }).composeKind, "rewrite");
	assert.equal(detectRequest({ configuration: { response_configuration_group_id: "summary_short" } }).composeKind, "summary");
	assert.match(composeSystem("base", "proofread"), /校对/);
	assert.match(composeSystem("base", "table"), /表格/);
});

test("#8 快捷入口：过期页带一键重开按钮，设置页显示快捷入口与直达网址", async () => {
	surge.reset();
	surge.done.length = 0;
	globalThis.$request = { url: "https://oauth2-open.qianwen.com/siri-llm/", method: "GET", headers: {} };
	globalThis.$argument = "";
	await runWeb();
	const expired = surge.done[0].response;
	assert.equal(expired.status, 403);
	assert.match(expired.body, /href="\/gateway\/oauth\/banned"/);
	assert.match(expired.body, /重新打开设置面板/);

	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "sk-o-1234567890abcd" } });
	panel.go("设置");
	assert.ok(panel.titles().includes("快捷入口"));
	assert.equal(panel.value("快捷入口", "直达网址"), "https://oauth2-open.qianwen.com/gateway/oauth/banned");
});

test("ShowModelTag：开启后对话与联网/兜底回答末尾附模型署名；写作工具不加署名；不污染多轮追问记忆", async t => {
	const up = await startUpstream((req, res) => {
		if (req.url.endsWith("/responses")) {
			return reply(res, {
				output: [
					{ type: "web_search_call", status: "completed" },
					{
						type: "message",
						content: [
							{
								type: "output_text",
								text: "北京今天晴。",
								annotations: [{ type: "url_citation", url: "https://weather.example.com", title: "天气" }],
							},
						],
					},
				],
			});
		}
		return reply(res, { content: [{ type: "text", text: "写作正文\n@@@\n精简\n正式\n口语" }] });
	});
	t.after(() => {
		surge.route = url => url;
		return up.close();
	});
	surge.reset();
	surge.route = url => url.replace("https://api.openai.com", up.url).replace("https://api.anthropic.com", up.url);

	// 对话 + 联网：显示署名（含联网标记），且不写入会话历史
	const chat = await trigger({ args: { Provider: "openai", OpenAIKey: "sk-o", WebSearch: "1", ShowModelTag: "1" } });
	assert.equal(chat.json.content, "北京今天晴。\n\n— ChatGPT · gpt-6.3-astra（配置） · 请求 low · 联网");
	assert.ok(!surge.store.get("SiriLLMSessions").includes("— ChatGPT"), "多轮追问记忆中不应包含署名");

	// 写作工具：绝不污染正文
	const comp = await trigger({ args: { Provider: "claude", ClaudeKey: "sk-c", ShowModelTag: "1" }, body: composeBody("写通知") });
	assert.equal(comp.json.body, "写作正文");

	// 设置面板开关可保存 ShowModelTag
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "sk-o-1234567890abcd" } });
	panel.go("设置");
	assert.ok(panel.labels("通用").includes("回答末尾显示模型署名"));
	const saved = await handleApi("save", JSON.stringify({ set: { ShowModelTag: "1" } }));
	assert.equal(saved.values.ShowModelTag, "1");
});
