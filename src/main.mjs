import { secondsLeft, splitBudget } from "./budget.mjs";
import { BLANK_REFINEMENTS, composeSystem, splitCompose } from "./compose.mjs";
import { classifyScene, isNative, sceneConfig, sceneFallback } from "./scenes.mjs";
import { parseVoiceDirective } from "./directives.mjs";
import { FEATURE_NAMES, identifyFeature, isEnabled } from "./features.mjs";
import { headerOf } from "./headers.mjs";
import { IMAGE_TOOL, generateImage, publishImage } from "./image.mjs";
import { callModel, imageRejected, toolsRejected } from "./llm.mjs";
import { complete, log, setLogLevel } from "./log.mjs";
import { notify } from "./notify.mjs";
import { APP, FIX_HINT, PARAMS } from "./platform.mjs";
import { contextRevision, recallConversation, rememberConversation } from "./session.mjs";
import { loadArgs } from "./settings.mjs";
import { IMAGE_GONE, SIRI_VISION_MODEL_ID, buildComposeBody, buildSiriBody, buildSiriImageBody, deriveSummary, describeShape, detectRequest, newSessionId, parseSiriRequest, sessionIdOf, stripImages, userText } from "./siri.mjs";
import { addUsage, recordPass, recordRequest } from "./state.mjs";
import { noVisionText, visionSummary } from "./vision.mjs";

const SSE_HEADERS = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" };
/** 配置有问题、拿不到服务商网址时，continue_url 用千问官网 */
const FALLBACK_SITE = "https://m.qianwen.com/";
/** 总共允许的时间用掉大半之后，剩下不足这么多秒就不再发起新的请求（画图、重试），直接说明原因 */
const MIN_SECONDS = 5;

const reasonOf = error => error?.message ?? String(error);
/** 把几行字拼成一段，空的行去掉 */
const lines = (...parts) => parts.filter(Boolean).join("\n");
/** 请求失败时显示给用户的回答（显示在 Siri 的回答里，或写作工具的正文里）。hint 是原因后面补充的一行建议 */
const failure = (cfg, reason, hint = "") => ({ ok: false, kind: "text", text: lines("请求失败", `服务商：${cfg.label} · ${cfg.model}`, `原因：${reason}`, hint), error: reason });
/** 服务商说图片有问题时，提醒用户这个模型可能不能识图 */
const imageHint = error => (imageRejected(error) ? "提示：这个模型可能不能识图，请换一个能识图的模型。" : "");
/** 日志里怎么称呼这一类请求 */
const ACTION = { chat: "对话", compose: "创作", vision: "视觉" };

/**
 * 通知里能写的出错原因。通知可能显示在锁屏上，所以不写请求的内容：
 * JSON 解析错误的说明里会带上一段原文，只说「数据格式有误」；其余的截短。
 * @param {unknown} error 捕获到的错误
 * @returns {string} 一句话
 */
const safeReason = error => (error instanceof SyntaxError ? "数据格式有误" : reasonOf(error).slice(0, 80));

/**
 * 这条请求没有用上你的模型、原样交给了千问：弹一条通知告诉你。
 * @param {string} subtitle 一句话说明发生了什么
 * @param {string} body 补充说明
 */
const notifyPassThrough = (subtitle, body) => notify("Siri 大模型", subtitle, body);

/**
 * 读出请求里的消息，并判断是 Siri 对话还是写作工具里的「撰写」（见 detectRequest）。
 * @param {string|object|undefined} raw `$request.body`
 * @param {Record<string, string>|undefined} headers `$request.headers`（里面的 User-Agent 用来认是哪一类功能，见 features.mjs）
 * @returns {{messages:{role:string,parts:object[]}[],mode:"chat"|"compose",contentKey:string,feature:"chat"|"compose"|"vision"}|null} 消息和请求种类；不是预期的格式时返回 null
 */
function readRequest(raw, headers) {
	try {
		const body = typeof raw === "string" ? JSON.parse(raw) : raw;
		log.debug("Siri 请求结构：", JSON.stringify(describeShape(body)));
		const format = detectRequest(body);
		format.feature = format.mode === "compose" ? "compose" : identifyFeature(headerOf(headers, "user-agent"), body);
		if (format.feature === "compose" && format.mode !== "compose") {
			format.mode = "compose";
			format.contentKey = body?.response_format?.json_schema?.content_property || "body";
		}
		// 只有 Siri 的话是语音转写出来的，才需要去掉「问千问」这类唤起说法；写作工具里是打字输入的要求，视觉智能是照片
		const messages = parseSiriRequest(body, { clean: format.feature === "chat" });
		return messages.length ? { messages, ...format } : null;
	} catch {
		return null;
	}
}

/**
 * 请求模型。模型或中转不支持工具调用时，去掉工具再试一次（这时只能聊天，不能画图、不能联网搜索）。
 * @param {object} cfg resolveConfig 的成功结果（有 serverTools 的话一并带上）
 * @param {object[]} input 内部消息
 * @param {object[]|undefined} tools 可以让模型调用的工具
 * @param {() => number} left 还剩多少秒
 * @returns {Promise<{text:string,toolCalls:object[],annotations?:object[]}>} 模型的回答
 */
async function askModel(cfg, input, tools, left, system) {
	try {
		return await callModel(cfg, input, { system, tools, serverTools: cfg.serverTools, timeout: left() });
	} catch (error) {
		if (cfg.forceSearch || !(tools || cfg.serverTools) || !toolsRejected(error) || left() < MIN_SECONDS) throw error;
		log.warn("模型或中转不支持工具调用，改用普通对话（不能画图，也不能联网搜索）");
		return { ...await callModel(cfg, input, { system, timeout: left() }), searchFailed: cfg.search };
	}
}

/**
 * 模型决定要画图后：请求画图接口，把图片存到本地，拿到给 Siri 的图片地址。
 * @param {object} cfg resolveConfig 的成功结果
 * @param {object[]} messages 内部消息（取不到画图描述时用用户说的话）
 * @param {{arguments:{prompt?:string,caption?:string}}} call 模型的工具调用
 * @param {string} replyText 模型同时说的话（可能为空）
 * @param {() => number} left 还剩多少秒
 * @returns {Promise<object>} 本次结果
 */
async function drawImage(cfg, messages, call, replyText, left) {
	const prompt = String(call.arguments?.prompt ?? "").trim() || userText(messages);
	const caption = String(call.arguments?.caption ?? "").trim() || replyText.trim() || prompt;
	const fail = reason => ({ ok: false, kind: "image", text: lines("画图失败", `绘图：${cfg.image.label} · ${cfg.image.model}`, `原因：${reason}`), error: reason });
	if (!prompt) return fail("模型没有给出画图的描述。");
	if (left() < MIN_SECONDS) return fail(`等待时间不够了，请在${PARAMS}里把 Timeout 调大一些。`);
	try {
		const metadata = {};
		const bytes = await generateImage(cfg.image, prompt, { timeout: left(), policy: cfg.policy, metadata });
		return { ok: true, kind: "image", ...metadata, text: caption, image: { ...publishImage(bytes), prompt } };
	} catch (error) {
		return fail(reasonOf(error));
	}
}

function failureType(error) {
	if ([401, 403].includes(error.status)) return "密钥或权限";
	if (error.status === 429) return "限流或额度";
	if (error.status === 408 || error.status === 504 || new RegExp("timeout|timed out|超时", "i").test(reasonOf(error))) return "超时";
	if (new RegExp("连不上|断网|network", "i").test(reasonOf(error))) return "网络异常";
	if (error.status === 404) return "模型或地址";
	if (new RegExp("联网|搜索").test(reasonOf(error))) return "联网失败";
	return "模型错误";
}

const sumUsage = (a, b) => a && b ? addUsage(a, b) : a || b;

// 写作工具与 Siri 口述写作共享配置，但只有前者使用正文和修改建议协议。
async function executeFeature({ mode, feature, composeKind }, cfg, messages, started) {
	const left = () => secondsLeft(started, cfg.timeout);
	if (feature === "vision" && !cfg.vision) return { ok: false, kind: "text", text: noVisionText(cfg), error: "当前模型不支持识图" };
	const system = mode === "compose" ? composeSystem(cfg.composePrompt, composeKind) : feature === "vision" ? cfg.visionPrompt : cfg.system;
	const tools = feature === "chat" && cfg.image?.ok && !cfg.forceSearch ? [IMAGE_TOOL] : undefined;
	try {
		const reply = await askModel(cfg, cfg.vision ? messages : stripImages(messages), tools, left, system);
		const call = tools && reply.toolCalls.find(item => item.name === IMAGE_TOOL.name);
		if (call) {
			const drawn = await drawImage(cfg, messages, call, reply.text, left);
			return { ...drawn, usage: sumUsage(reply.usage, drawn.usage), searched: reply.searched };
		}
		const { body, refinements } = mode === "compose" ? splitCompose(reply.text) : { body: reply.text.trim() };
		if (!body) return { ...failure(cfg, "模型没有返回内容。"), usage: reply.usage };
		return { ...reply, ok: true, kind: "text", text: body, refinements };
	} catch (error) {
		const type = failureType(error);
		const reason = reasonOf(error);
		const tips = {
			"限流或额度": "请求过于频繁或额度不足，请稍后再试。",
			"超时": "等待超时，请降低思考等级或调整场景等待时间。",
			"密钥或权限": "请检查密钥和模型访问权限。",
			"网络异常": "请检查网络连接和请求策略。",
		};
		const hint = cfg.forceSearch && toolsRejected(error) ? "强制联网失败，服务商拒绝了搜索工具。" : tips[type] || imageHint(error);
		return { ...failure(cfg, reason, hint), failureType: type, usage: error.usage, actualModel: error.actualModel };
	}
}

/** 在最后一条用户消息的第一个文本片段上解析并剥离语音口令（不修改入参） */
function applyDirective(messages) {
	const lastIndex = messages.findLastIndex(m => m.role === "user");
	if (lastIndex < 0) return { directive: null, messages };
	const target = messages[lastIndex];
	const partIndex = target.parts.findIndex(p => p.type === "text" && !p.text.startsWith("[图片："));
	if (partIndex < 0) return { directive: null, messages };
	const directive = parseVoiceDirective(target.parts[partIndex].text);
	if (!directive.matched) return { directive: null, messages };
	const nextParts = target.parts.map((part, idx) => (idx === partIndex ? { ...part, text: directive.cleaned } : part));
	const nextMessages = messages.map((msg, idx) => (idx === lastIndex ? { ...msg, parts: nextParts } : msg));
	return { directive, messages: nextMessages };
}

// 所有展示附注在保存上下文后追加。思考等级是请求值，服务商未回传型号时标明来自配置。
function withModelTag(outcome, cfg, mode, args, ms, model, search) {
	if (!outcome.ok || mode === "compose") return outcome;
	let text = outcome.text;
	if (search === "未确认") text += "\n\n未确认联网，以上回答可能不含最新信息。";
	if (search === "失败") text += "\n\n联网失败，以上为普通回答。";
	if (args.ShowModelTag !== "1") return { ...outcome, text };
	const image = outcome.kind === "image";
	const style = args.TagStyle || "standard";
	const parts = [style !== "simple" && (image ? cfg.image.label : cfg.label), model + (outcome.actualModel ? "" : "（配置）")];
	if (style !== "simple") {
		if (image) parts.push("绘图");
		else if (cfg.effort) parts.push("请求 " + cfg.effort);
		if (search === "已联网") parts.push("联网");
		if (outcome.fallback) parts.push("兜底");
	}
	if (style === "detail") parts.push((ms / 1000).toFixed(1) + " 秒", outcome.usage ? outcome.usage.total + " Token" : "用量未返回");
	return { ...outcome, text: text + "\n\n— " + parts.filter(Boolean).join(" · ") };
}

/**
 * 这条请求属于哪段会话、前文是什么。追问发往 /v1/sessions/<会话号>/responses，请求里只有新的一句话，
 * 前文要从自己存的对话里取回来，接在新的话前面；第一次提问就新开一个会话号。
 * @param {string|undefined} url `$request.url`
 * @param {object[]} asked 请求里的内部消息
 * @returns {{session:{id:string,resumed:boolean},messages:object[]}} 会话，以及要发给模型的完整消息
 */
function openSession(url, asked, args, provider) {
	const id = sessionIdOf(url);
	const full = asked.some(message => message.role === "assistant");
	const last = asked.findLastIndex(message => message.role === "user");
	const stored = id && args.KeepContext !== "0" ? recallConversation(id, Date.now(), provider) : [];
	// 带完整前文的客户端也遵守清理和服务商隔离。原始新请求里的写作素材仍保留。
	if (full && last > 0) {
		if (args.KeepContext === "0" || (id && !stored.length)) asked = asked.slice(last);
		else {
			const history = asked.slice(0, last);
			const images = stored.some(m => m.parts.some(part => part.type === "image"));
			const previous = args.KeepPhotos === "0" || (id && !images) ? stripImages(history, IMAGE_GONE) : history;
			asked = [...previous.map(m => m.role !== "assistant" ? m : { ...m, parts: m.parts.map(part => {
				const original = stored.find(old => old.role === "assistant" && old.parts[0]?.text && part.text?.startsWith(old.parts[0].text + "\n\n— "));
				return original ? original.parts[0] : part;
			}) }), ...asked.slice(last)];
		}
	}
	if (!id) return { session: { id: newSessionId(), resumed: false }, messages: asked };
	let before = full ? [] : stored;
	if (args.KeepPhotos === "0") before = stripImages(before, IMAGE_GONE);
	const photos = before.flatMap(message => message.parts).filter(part => part.type === "image").length;
	if (before.length) log.info(`追问：带上前文 ${before.length} 条，照片 ${photos} 张`);
	else log.warn("追问：没找到这段对话的前文（已过期或没存下来），只按这一句回答");
	return { session: { id, resumed: true }, messages: [...before, ...asked] };
}

/**
 * 按请求种类把结果包成响应体：写作工具要 {body, refinements}，Siri 要文字或图片回答。
 * @param {{mode:"chat"|"compose",feature:string,contentKey:string,outcome:object,messages:object[],continueUrl:string,session:{id:string,resumed:boolean}}} options mode 是请求种类；contentKey 是请求要求的放正文的键；outcome 是本次结果；messages 用来取标题；session 是这条响应所属的会话
 * @returns {string} 完整的 SSE 文本
 */
function buildBody({ mode, feature, contentKey, outcome, messages, continueUrl, session }) {
	if (mode === "compose") return buildComposeBody({ text: outcome.text, refinements: outcome.refinements ?? BLANK_REFINEMENTS, contentKey, continueUrl, session });
	if (feature === "vision") return buildSiriBody({ text: outcome.text, continueUrl, summary: visionSummary(outcome.text), model: SIRI_VISION_MODEL_ID, session, annotations: outcome.annotations });
	const summary = deriveSummary(messages);
	return outcome.ok && outcome.kind === "image" ? buildSiriImageBody({ ...outcome.image, caption: outcome.text, summary, continueUrl, session }) : buildSiriBody({ text: outcome.text, continueUrl, summary, session, annotations: outcome.annotations });
}

// 已经取得模型结果后，统计失败不能再把原始请求交给另一家。
function recordSafely(entry) {
	try { recordRequest(entry); }
	catch (error) {
		notify("Siri 大模型", "未能保存请求统计", lines("原因：" + safeReason(error), "详细情况看 " + APP + " 的日志。"));
		log.warn("请求统计未写入：" + safeReason(error));
	}
}

/**
 * http-request 脚本入口：拦下 Siri 发往千问的请求，改调你配置的模型，再按千问的格式把结果交给 Siri。
 * 任何环节出错都保证只调用一次 `$done`：看不懂的请求原样放行（同时弹一条通知），其余错误显示在 Siri 的回答里。
 * @returns {Promise<void>} `$done` 被调用后结束
 */
export async function run() {
	let finished = false;
	const finish = payload => {
		if (finished) return;
		finished = true;
		complete(payload);
	};
	try {
		const args = loadArgs();
		setLogLevel(args.LogLevel);
		const request = readRequest(globalThis.$request?.body, globalThis.$request?.headers);
		if (!request) {
			log.warn("请求体不是预期的 Siri 格式，已原样放行");
			notifyPassThrough("请求格式看不懂，已交给千问", lines("这条请求不是预期的 Siri 对话，没有用你的模型。", "把日志等级调到 DEBUG 再问一次，日志里会有请求的结构。"));
			return finish({});
		}

		const { mode, contentKey, feature } = request;
		if (isNative(args) || !isEnabled(args, feature)) {
			log.info(`${FEATURE_NAMES[feature]}已在设置里关闭，原样放行`);
			recordPass(feature);
			return finish({});
		}
		const directivesOn = args.EnableDirectives !== "0";
		const { directive, messages: askedMessages } = feature === "chat" && directivesOn ? applyDirective(request.messages) : { directive: null, messages: request.messages };
		if (directive?.passthrough) {
			log.info("命中语音口令，原样放行给千问");
			recordPass(feature);
			return finish({});
		}
		const text = userText(askedMessages);
		const scene = classifyScene(feature, text, directive, args.AutoScenes !== "0");
		let cfg = sceneConfig(args, scene, { directive, text, feature });
		const started = Date.now();
		const revision = contextRevision();
		const { session, messages } = openSession(globalThis.$request?.url, askedMessages, args, cfg.provider);
		const fallback = sceneFallback(args, cfg);
		const budget = splitBudget(cfg.timeout || 60, fallback && fallback.kind !== "qianwen");
		const fix = directive?.provider && directive.provider !== "main" ? "请先配置该服务商，或重说「用主模型」加原问题。" : FIX_HINT;
		let outcome = cfg.ok ? await executeFeature(request, { ...cfg, timeout: budget.primary }, messages, started)
			: { ok: false, kind: "text", text: lines("还没配置好", "原因：" + cfg.error, "处理：" + fix), error: cfg.error, failureType: "配置错误" };

		const wantedSearch = cfg.search || cfg.forceSearch || directive?.webSearch === true;
		let usedMessages = messages;
		if (!outcome.ok && fallback && outcome.kind !== "image") {
			if (fallback.kind === "qianwen") {
				notify("Siri 大模型", "主模型失败，已按设置切回千问", wantedSearch ? "未确认联网。" : "本次由千问处理。");
				recordPass(feature);
				return finish({});
			}
			const remaining = Math.min(35, secondsLeft(started, budget.total));
			if (remaining >= MIN_SECONDS) {
				// 服务商切换时只发当前问题，绝不复制原模型的会话缓存。
				const input = fallback.provider === cfg.provider ? messages : askedMessages.slice(askedMessages.findLastIndex(message => message.role === "user"));
				const backup = await executeFeature(request, { ...fallback, timeout: remaining }, input, Date.now());
				const usage = sumUsage(outcome.usage, backup.usage);
				if (backup.ok) {
					cfg = fallback;
					usedMessages = input;
					outcome = { ...backup, usage, fallback: true, fallbackReason: outcome.failureType || "主模型失败" };
				} else {
					outcome.usage = usage;
					outcome.text += "\n备用模型也失败了（" + (backup.failureType || "请求失败") + "）。";
				}
			}
		}

		const ms = Date.now() - started;
		const image = outcome.kind === "image";
		const model = outcome.actualModel || (image ? cfg.image?.model : cfg.model);
		const search = outcome.searched ? "已联网" : !wantedSearch ? "关闭" :
			!outcome.ok || outcome.searchFailed || outcome.fallback || !cfg.serverTools ? "失败" : "未确认";
		if (mode === "compose" && outcome.ok && ["失败", "未确认"].includes(search)) notify("Siri 大模型", "写作工具未确认联网", "请核实文中时效信息。");
		recordSafely({
			ok: outcome.ok,
			kind: outcome.kind,
			feature,
			provider: image ? cfg.image?.provider : cfg.provider,
			label: image ? cfg.image?.label : cfg.label,
			model, modelSource: outcome.actualModel ? "返回" : "配置",
			scene: image ? "Draw" : scene, search, effort: cfg.effort,
			failureType: outcome.failureType, fallbackReason: outcome.fallbackReason,
			ms,
			chars: outcome.text.length,
			error: outcome.error,
			...(outcome.usage && { usage: outcome.usage }),
			...(outcome.fallback && { fallback: true }),
			...(directive?.labels?.length && { directive: directive.labels.join(" · ") }),
		});
		log.info(`${outcome.kind === "image" ? "绘图" : ACTION[feature]} ${cfg.label ?? "-"} ${cfg.model ?? "-"} ${outcome.ok ? "成功" : `失败：${outcome.error}`} · ${ms} 毫秒 · ${outcome.text.length} 字`);

		if (outcome.ok && args.KeepContext !== "0" && contextRevision() === revision) {
			// 模型看不见照片就不存：存了也用不上，还占着本地存储
			const talk = cfg.vision && args.KeepPhotos !== "0" ? usedMessages : stripImages(usedMessages, IMAGE_GONE);
			rememberConversation(session.id, [...talk, { role: "assistant", parts: [{ type: "text", text: outcome.text }] }], Date.now(), cfg.provider);
		}

		const continueUrl = cfg.site || FALLBACK_SITE;
		const displayOutcome = withModelTag(outcome, cfg, mode, args, ms, model, search);
		const body = buildBody({ mode, feature, contentKey, outcome: displayOutcome, messages, continueUrl, session });
		finish({ response: { status: 200, headers: SSE_HEADERS, body } });
	} catch (error) {
		log.error(reasonOf(error));
		// 已经交出响应之后才出的错，请求并没有放行，不用通知
		if (!finished) notifyPassThrough("脚本出错，请求已交给千问", lines(`原因：${safeReason(error)}`, `详细情况看 ${APP} 的日志。`));
		finish({});
	}
}
