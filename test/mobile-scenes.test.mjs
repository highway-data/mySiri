import assert from "node:assert/strict";
import { test } from "node:test";
import { surge, setInput } from "./surge-global.mjs";
import { AGENTS, composeBody, fakePng, joinDeltas, parseFrames, reply, siriBody, startUpstream, visionBody } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";
import { run } from "../src/main.mjs";
import { run as account } from "../src/account.mjs";
import { parseVoiceDirective } from "../src/directives.mjs";
import { buildRequest, parseResponse } from "../src/llm.mjs";
import { splitBudget } from "../src/budget.mjs";
import { classifyScene, isNative, sceneConfig } from "../src/scenes.mjs";
import { loadImage, readState, recordRequest, saveImage, CHUNK_CHARS } from "../src/state.mjs";
import { recallConversation } from "../src/session.mjs";
import { readSettings } from "../src/settings.mjs";
import { handleApi } from "../src/web-api.mjs";

const base = { Provider: "openai", OpenAIKey: "mock-a", ReasoningEffort: "low" };
const api = (action, data = {}) => handleApi(action, JSON.stringify(data));
const ok = (text = "回答", extra = {}) => ({
	output: [{ type: "message", content: [{ type: "output_text", text }] }],
	model: "gpt-actual", usage: { input_tokens: 22, output_tokens: 8 }, ...extra,
});
const chat = text => siriBody([{ type: "text", text }]);
const photo = { type: "image_url", image_url: { url: "data:image/png;base64,QUJDRA==" } };
const follow = id => "https://prod-yabuli.qianwen.com/v1/sessions/" + id + "/responses";
async function setup(t, handler = () => ok()) {
	surge.reset();
	globalThis.$argument = base;
	const up = await startUpstream((req, res) => {
		const data = handler(req, up.requests.length);
		reply(res, data, data.error?.status ?? 200);
	});
	surge.route = url => url.replace(/^https:\/\/[^/]+/, up.url);
	t.after(() => {
		surge.route = url => url;
		assert.deepEqual(surge.blocked, []);
		return up.close();
	});
	return up.requests;
}
async function ask(text, args = {}, options = {}) {
	surge.done.length = 0;
	setInput({ argument: { ...base, ...args }, body: chat(text), ...options });
	await run();
	assert.equal(surge.done.length, 1);
	const result = surge.done[0].response;
	if (!result) return null;
	const frames = parseFrames(result.body);
	return { ...joinDeltas(frames).json, id: frames.find(f => f.event === "session.created")?.data["session.created"].id };
}

test("1、11 长词优先、保留动作和时间限定，三段口令组合及概念反例", () => {
	for (const [input, output] of [
		["联网搜索今天的新闻", "今天的新闻"], ["用 GPT 写一封邮件", "写一封邮件"],
		["用 Claude 分析这份报告", "分析这份报告"], ["用 Gemini 查今天油价", "查今天油价"],
		["搜一下最新消息", "最新消息"], ["深度分析这份报告", "深度分析这份报告"],
		["联网搜索是什么", "联网搜索是什么"], ["深度思考是什么", "深度思考是什么"],
		["今天星期几", "今天星期几"],
	]) assert.equal(parseVoiceDirective(input).cleaned, output);
	assert.equal(parseVoiceDirective("用 Gemini 查今天油价").webSearch, true);
	const combined = parseVoiceDirective("这次用 GPT 深度思考并联网查一下最近趋势");
	assert.deepEqual([combined.provider, combined.effort, combined.webSearch, combined.cleaned], ["openai", "high", true, "最近趋势"]);
	for (const [i, word] of ["快速回答", "仔细想想", "深度思考", "极限思考", "最高等级思考"].entries()) {
		assert.equal(parseVoiceDirective(word + "怎么选").effort, ["low", "medium", "high", "xhigh", "max"][i]);
	}
});

test("9 本地识别八个场景，系统入口优先，不确定或关闭时跟随默认", () => {
	for (const [text, key] of [["今天星期几", "Daily"], ["今天有什么重要新闻", "Search"], ["帮我分析一下这两个方案的优劣", "Deep"], ["帮我写一封商务邮件", "Compose"], ["把这段话翻译成英文", "Translate"], ["帮我总结一下这篇文章", "Summary"], ["画一张雪山风景图", "Draw"]]) {
		assert.equal(classifyScene("chat", text), key);
		assert.equal(classifyScene("chat", text, null, false), "Daily");
	}
	assert.equal(classifyScene("vision", "翻译"), "Vision");
	assert.equal(classifyScene("compose", "总结"), "Compose");
});

test("3、8 无写作 UA 的各子模式及 schema 统一按写作开关、提示词和模型执行", async t => {
	const calls = await setup(t, () => ok("正文\n@@@\n一\n二\n三"));
	const args = { ComposeEffort: "high", ComposeProvider: "openai", ComposeModel: "gpt-6.3-astra-w", ShowModelTag: "1", ComposePrompt: "书面语" };
	for (const [group, kind] of [["rewrite_a", "改写"], ["proofread", "校对"], ["summary", "摘要"], ["bullet_list", "要点"], ["table", "表格"]]) {
		const body = { ...chat("深度思考原文"), configuration: { response_configuration_group_id: group } };
		const options = { body, headers: { "User-Agent": AGENTS.chat } };
		assert.equal(await ask("", { ...args, EnableCompose: "0" }, options), null);
		const result = await ask("", args, options);
		assert.equal(result.body, "正文");
		assert.deepEqual(result.refinements, ["一", "二", "三"]);
		const req = calls.at(-1).body;
		assert.ok(req.instructions.includes(kind) && req.instructions.includes("书面语"));
		assert.equal(req.input[0].content[0].text, "深度思考原文");
		assert.equal(req.reasoning.effort, "high");
		assert.equal(req.model, args.ComposeModel);
	}
	assert.equal(await ask("", { EnableCompose: "0" }, { body: composeBody("文本", { configuration: {} }) }), null);
	assert.equal(calls.length, 5);
});

test("2、10 强制联网无执行证据或上游拒收时阻止普通回答和兜底，自动模式降级有提示", async t => {
	const calls = await setup(t, (_, n) => [2, 3].includes(n) ? { error: { message: "unsupported tools", status: 400 } } : ok("普通答案"));
	const args = { SearchSearch: "force", FallbackProvider: "qianwen", ImageProvider: "openai" };
	for (let i = 0; i < 2; i++) {
		const result = await ask("今天新闻", args);
		assert.doesNotMatch(result.content, /普通答案/);
		assert.match(result.content, /请求失败/);
		assert.equal(calls[i].body.tool_choice, "required");
		assert.deepEqual(calls[i].body.tools, [{ type: "web_search" }]);
	}
	assert.equal(calls.length, 2);
	assert.equal(readState().usage.total, 30);
	const soft = await ask("今天的天气", { SearchSearch: "auto" });
	assert.match(soft.content, /普通答案.*\n\n联网失败/);
	assert.equal(calls[3].body.tools, undefined);
	await ask("不要联网，今天的天气", { WebSearch: "1", SearchSearch: "force" });
	assert.equal(calls[4].body.tools, undefined);
	await ask("解释一下相对论", { DailySearch: "auto" });
	assert.equal(calls[5].body.tools, undefined);
});

test("5、12 无引用的搜索记录、回传型号、署名三档和上下文隔离", async t => {
	const calls = await setup(t, () => ok("答案", { output: [{ type: "web_search_call", status: "completed" }, ...ok("答案").output] }));
	const args = { ShowModelTag: "1", SearchSearch: "force", SearchEffort: "medium" };
	const first = await ask("今天新闻", args);
	assert.equal(first.content, "答案\n\n— ChatGPT · gpt-actual · 请求 medium · 联网");
	assert.equal(readState().last.modelSource, "返回");
	assert.equal((await ask("今天新闻", { ...args, TagStyle: "simple" }, { url: follow(first.id) })).content, "答案\n\n— gpt-actual");
	assert.ok(!JSON.stringify(calls[1].body.input).includes("—"));
	assert.match((await ask("今天新闻", { ...args, TagStyle: "detail" })).content, /联网 · \d+\.\d 秒 · 30 Token/);
	const stream = parseResponse(200, 'data: {"type":"response.web_search_call.completed"}\n\ndata: {"type":"response.completed","response":{"model":"actual-stream"}}\n\n');
	assert.equal(stream.actualModel, "actual-stream");
	assert.equal(stream.searched, true);
	assert.equal(parseResponse(200, JSON.stringify({ candidates: [{ groundingMetadata: { webSearchQueries: ["q"] } }], modelVersion: "g-flash" })).actualModel, "g-flash");
	assert.equal(parseResponse(200, JSON.stringify({ content: [{ type: "web_search_tool_result", content: { type: "web_search_tool_result_error" } }] })).searchFailed, true);
});

test("4 写入失败、假成功、非法档位、缺密钥、无效超时均不能误报成功", async () => {
	surge.reset();
	globalThis.$argument = { ...base, VisionProvider: "gemini" };
	assert.match((await api("state")).issues.Vision, /密钥/);
	for (const set of [{ VisionProvider: "gemini" }, { ComposeEffort: "huge" }, { DeepTimeout: 111 }, { DeepMaxTokens: -1 }, { DailySearch: "always" }, { SummaryProvider: "claude", ClaudeKey: "c", SummaryEffort: "max" }]) {
		await assert.rejects(api("save", { set }));
		assert.deepEqual(readSettings(), {});
	}
	const real = $persistentStore.write;
	try {
		for (const result of [false, true]) {
			$persistentStore.write = () => result;
			await assert.rejects(api("save", { set: { Timeout: 41 } }), /保存失败/);
		}
	} finally { $persistentStore.write = real; }
	const panel = await openPanel({ args: { ...base, VisionProvider: "gemini" } });
	assert.equal(panel.hero().querySelector(".badge").textContent, "未配置");
});

test("4 删除自定义服务商一起清除相关路由、绘图、备用模型，保留其它覆盖", async () => {
	surge.reset();
	globalThis.$argument = base;
	const set = { CustomIds: "abc", Custom_abc_Name: "test", Custom_abc_URL: "https://example.com", Custom_abc_Model: "m", TranslateEffort: "medium" };
	for (const key of ["Vision", "Compose", "Deep", "Fallback", "Image"]) Object.assign(set, { [key + "Provider"]: "custom:abc", [key + "Model"]: "m" });
	await api("save", { set });
	const cleared = await api("save", { set: { CustomIds: "" } });
	assert.equal(cleared.values.TranslateEffort, "medium");
	for (const key of ["Vision", "Compose", "Deep", "Fallback", "Image"]) {
		assert.equal(cleared.values[key + "Provider"], "");
		assert.equal(cleared.values[key + "Model"], "");
	}
});

test("6 缓存按服务商隔离，清统计、只删照片、清会话、清绘图分别生效", async t => {
	const calls = await setup(t);
	const args = { VisionProvider: "gemini", GeminiKey: "mock-g" };
	const first = await ask("", args, { body: visionBody([photo]) });
	await api("clear-stats");
	assert.ok(JSON.stringify(recallConversation(first.id)).includes("QUJDRA"));
	await ask("追问", args, { url: follow(first.id) });
	assert.equal(calls[1].body.input.length, 1);
	assert.ok(!JSON.stringify(calls[1].body).includes("QUJDRA"));
	const next = await ask("", args, { body: visionBody([photo]) });
	saveImage({ id: "abc", mime: "image/png", b64: "a".repeat(CHUNK_CHARS + 8) });
	await api("clear-data", { target: "photos" });
	assert.ok(!JSON.stringify(recallConversation(next.id)).includes("QUJDRA"));
	assert.equal(recallConversation(next.id).length, 2);
	await api("clear-data", { target: "sessions" });
	assert.deepEqual(recallConversation(next.id), []);
	assert.ok(loadImage("abc"));
	await api("clear-data", { target: "images" });
	assert.equal(loadImage("abc"), null);
	assert.ok(!surge.store.has("SiriLLMImage_abc_1"));
	assert.equal(readState().ok, 2);
	await ask("", { ...args, KeepPhotos: "0" }, { body: visionBody([photo]) });
	assert.ok(!surge.store.get("SiriLLMSessions").includes("QUJDRA"));
	const hidden = await ask("不保存", { KeepContext: "0" });
	assert.deepEqual(recallConversation(hidden.id), []);
	await assert.rejects(api("clear-data", { target: "everything" }));
});

test("6 清理时尚在执行的请求不能重新写回旧上下文", async t => {
	await setup(t, () => { void api("clear-data", { target: "sessions" }); return ok(); });
	const result = await ask("问题");
	assert.deepEqual(recallConversation(result.id), []);
});

test("7 主备共享超时，区分限流、密钥、超时、网络，关闭兜底后不重试", async t => {
	assert.deepEqual(splitBudget(110, true), { primary: 75, total: 110 });
	assert.deepEqual(splitBudget(10, true), { primary: 5, total: 10 });
	const calls = await setup(t, (_, i) => i === 2 ? ok("备用回答") : { error: { status: i === 1 ? 429 : i === 3 ? 401 : 504, message: "无结果" } });
	const args = { FallbackProvider: "openai", FallbackModel: "gpt-6.3-astra-2", Timeout: 110 };
	assert.equal((await ask("问题", args)).content, "备用回答");
	assert.equal(readState().last.fallbackReason, "限流或额度");
	assert.ok(surge.calls[0].timeout <= 75 && surge.calls[1].timeout <= 35);
	await ask("问题", { ...args, DailyFailure: "stop" });
	assert.equal(readState().last.failureType, "密钥或权限");
	await ask("问题", { ...args, DailyFailure: "stop" });
	assert.equal(readState().last.failureType, "超时");
	assert.equal(calls.length, 4);
	await ask("问题", { Provider: "relay", RelayURL: "http://127.0.0.1:1", RelayModel: "example" });
	assert.equal(readState().last.failureType, "网络异常");
});

test("8、11 单一密钥分场景设档、跨服务商复用对应凭据、单次覆盖与恢复", async t => {
	const calls = await setup(t);
	const args = { DailyEffort: "low", ComposeEffort: "high", TranslateEffort: "medium", SummaryProvider: "gemini", GeminiKey: "mock-g",
		TranslateModel: "gpt-6.3-astra-translate", TranslateTimeout: "32", TranslateMaxTokens: "800", TranslatePrompt: "只翻译" };
	for (const text of ["你好", "写一封信", "帮我翻译成英文", "最高等级思考帮我翻译一段", "帮我翻译一段", "总结这篇文章"]) await ask(text, args);
	assert.deepEqual(calls.slice(0, 5).map(c => c.body.reasoning.effort), ["low", "high", "medium", "max", "medium"]);
	assert.equal(calls[2].body.max_output_tokens, 800);
	assert.ok(calls[2].body.instructions.startsWith("只翻译"));
	assert.equal(calls[2].body.model, args.TranslateModel);
	assert.ok(surge.calls[2].timeout <= 32);
	assert.equal(calls[2].headers.authorization, "Bearer mock-a");
	assert.equal(calls[5].headers.authorization, "Bearer mock-g");
	assert.match((await ask("用 Claude 问天气", args)).content, /用主模型/);
	assert.equal(calls.length, 6);
	await ask("用主模型总结这篇文章", args);
	assert.equal(calls[6].headers.authorization, "Bearer mock-a");
});

test("8 Gemini 联网原生请求同时保留思考等级、输出上限和搜索工具", () => {
	const cfg = sceneConfig({ ...base, GeminiKey: "mock", SearchProvider: "gemini", SearchEffort: "high", SearchMaxTokens: "888", SearchSearch: "auto" }, "Search");
	const req = JSON.parse(buildRequest(cfg, "sys", [], { serverTools: cfg.serverTools }).body);
	assert.deepEqual(req.generationConfig, { maxOutputTokens: 888, thinkingConfig: { thinkingLevel: "HIGH" } });
	assert.deepEqual(req.tools, [{ google_search: {} }]);
});

test("13 快速、均衡、专业、永久和限时原生模式，不更改接管开关", async t => {
	const calls = await setup(t);
	for (const mode of ["fast", "balanced", "pro"]) await ask("你好", { QuickMode: mode, DailyEffort: "medium" });
	assert.deepEqual(calls.map(c => c.body.reasoning.effort), ["low", "medium", "high"]);
	assert.equal(await ask("你好", { QuickMode: "native" }), null);
	assert.equal(await ask("你好", { NativeUntil: String(Date.now() + 60000) }), null);
	assert.equal(isNative({ NativeUntil: "500" }, 500), false);
	assert.equal(await ask("原版千问，查天气"), null);
	surge.done.length = 0;
	setInput({ argument: { ...base, QuickMode: "native" } });
	await account();
	assert.deepEqual(surge.done, [{}]);
	assert.equal(calls.length, 3);
});

test("14 按场景累计次数、用量覆盖、平均耗时与失败，超过历史窗口后仍保留并可重置", async () => {
	surge.reset();
	globalThis.$argument = base;
	for (let i = 0; i < 25; i++) recordRequest({ scene: "Deep", kind: "text", ok: !!i, ms: 120, ...(i && { usage: { total: 15 } }) });
	const view = await api("state");
	assert.equal(view.history.length, 20);
	assert.deepEqual(view.sceneStats.Deep, { count: 25, success: 24, reported: 24, ms: 3000, tokens: 360 });
	assert.deepEqual((await api("clear-stats")).sceneStats, {});
});

test("8、13 场景页草稿可单独试用、保存、恢复默认，快捷模式不夹带未保存草稿", async t => {
	const calls = await setup(t);
	const panel = await openPanel({ args: base });
	panel.go("场景");
	panel.row("场景管理", "深度分析").click();
	panel.choose(panel.select("深度分析", "思考等级"), "high");
	panel.type(panel.input("深度分析", "最长等待（秒）"), "70");
	panel.type(panel.areaOf("深度分析", "专属提示词"), "按步骤分析");
	panel.cardButton("深度分析", "测试当前场景").click();
	assert.equal(calls.length, 0);
	panel.answer("测试");
	await panel.settle();
	assert.equal(calls[0].body.reasoning.effort, "high");
	assert.ok(calls[0].body.instructions.includes("按步骤分析"));
	assert.deepEqual(readSettings(), {});
	panel.go("概览");
	panel.cardButton("快捷模式", "快速").click();
	await panel.settle();
	assert.equal(readSettings().QuickMode, "fast");
	assert.equal(readSettings().DeepEffort, undefined);
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().DeepEffort, "high");
	panel.go("场景");
	panel.row("场景管理", "深度分析").click();
	panel.cardButton("深度分析", "跟随默认配置").click();
	panel.button("保存").click();
	await panel.settle();
	assert.equal(readSettings().DeepEffort, "");
});


test("6、12 客户端带回完整历史时过滤展示署名，跨家、已清除或停用记忆时只发当前问题", async t => {
	const calls = await setup(t);
	const first = await ask("原文", { ShowModelTag: "1" });
	const body = { input: [
		...chat("原文").input,
		{ type: "message", message: { role: "assistant", content: first.content } },
		...chat("本次提问").input,
	] };
	const options = { url: follow(first.id), body };
	await ask("", {}, options);
	assert.deepEqual(calls.at(-1).body.input.map(m => m.content[0].text), ["原文", "回答", "本次提问"]);
	await ask("", { KeepContext: "0" }, options);
	assert.equal(calls.at(-1).body.input.length, 1);
	await ask("", { DailyProvider: "gemini", GeminiKey: "synthetic" }, options);
	assert.equal(calls.at(-1).body.messages.length, 2);
	assert.equal(calls.at(-1).body.messages[1].content, "本次提问");
	await api("clear-data", { target: "sessions" });
	await ask("", {}, options);
	assert.equal(calls.at(-1).body.input.length, 1);
});

test("2、5 OpenAI 单独的引用不能证明搜索执行，失败标记优先于引用", async t => {
	await setup(t, (_, index) => {
		const r = ok();
		r.output[0].content[0].annotations = [{ type: "url_citation", title: "例", url: "https://example.com" }];
		if (index === 2) r.output.unshift({ type: "web_search_call", status: "failed" });
		return r;
	});
	assert.match((await ask("联网搜索今天新闻")).content, /强制联网失败/);
	assert.match((await ask("今天新闻", { SearchSearch: "auto" })).content, /联网失败/);
	assert.equal(readState().last.search, "失败");
});

test("8 场景选择模型使用该服务商密钥，面板不回传密钥，草稿不会切换主服务商", async t => {
	const calls = await setup(t, () => ({ data: [{ id: "gemini-flash" }] }));
	const panel = await openPanel({ args: base });
	panel.go("场景");
	panel.row("场景管理", "视觉智能").click();
	panel.choose(panel.select("视觉智能", "服务商"), "gemini");
	panel.type(panel.input("视觉智能", "Gemini 密钥"), "test-secret-1234567890000");
	panel.cardButton("视觉智能", "选择").click();
	await panel.settle();
	assert.equal(calls[0].headers.authorization, "Bearer test-secret-1234567890000");
	assert.deepEqual(panel.sheetItems(), ["gemini-flash"]);
	panel.sheet().findAll(e => e.hasClass("pick"))[0].click();
	panel.choose(panel.select("视觉智能", "思考等级"), "medium");
	panel.button("保存").click();
	await panel.settle();
	const view = await api("state");
	assert.equal(view.values.Provider, "openai");
	assert.equal(view.values.VisionModel, "gemini-flash");
	assert.ok(!JSON.stringify(view).includes("test-secret-1234567890000"));
	assert.ok(!panel.dump().includes("test-secret-1234567890000"));
});

test("5、14 图片署名、请求记录与绘图用量采用出图接口回传，合并规划阶段用量", async t => {
	const calls = await setup(t, (_, n) => n === 1 ?
		ok("", { output: [{ type: "function_call", name: "generate_image", arguments: JSON.stringify({ prompt: "风景", caption: "雪山" }) }] }) :
		{ model: "actual-image", data: [{ b64_json: Buffer.from(fakePng(16, 16)).toString("base64") }], usage: { total_tokens: 90 } });
	await ask("画一张雪山风景图", { ImageProvider: "openai", ShowModelTag: "1", DrawEffort: "medium" });
	assert.equal(calls.length, 2);
	assert.equal(calls[0].body.reasoning.effort, "medium");
	assert.equal(readState().last.model, "actual-image");
	assert.equal(readState().scenes.Draw.tokens, 120);
	assert.match(surge.done.at(-1).response.body, /actual-image/);
});
