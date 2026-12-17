import { ICONS } from "./web-symbols.mjs";
import { SCENES, SCENE_FIELDS, MODE_DEFAULTS, hasOverrides, sceneConfig, isNative } from "./scenes.mjs";
import { clearContext } from "./session.mjs";
import { describeAccount } from "./account.mjs";
import { ARGUMENTS } from "./arguments.mjs";
import { cachedBalance, getBalance, supportsBalance } from "./balance.mjs";
import { bytesToBase64 } from "./bytes.mjs";
import { DEFAULT_COMPOSE_PROMPT } from "./compose.mjs";
import { TIMEOUT, defaultSystemPrompt, maskKey, resolveConfig, resolveFallbackConfig, resolveFeatureConfig, resolveImageConfig } from "./config.mjs";
import { ENTRY_PATH, OAUTH_HOST, USER_AGENT } from "./constants.mjs";
import { CUSTOM_FIELDS, FORMATS, MAX_CUSTOM, TEMPLATES, customName, parseCustomName, parseIds, parseProviderId } from "./custom.mjs";
import { describeFeatures } from "./features.mjs";
import { generateImage, inspectImage } from "./image.mjs";
import { failureText } from "./llm.mjs";
import { isChatModel, listModels } from "./models.mjs";
import { describeEntry, describeTest } from "./panel.mjs";
import { DEFAULT_OPENAI_REASONING_EFFORT, DEFAULT_PROVIDER, PROVIDER_REASONING, PROVIDERS, REASONING_EFFORTS, resolveProviderName } from "./providers.mjs";
import { clearSettings, loadArgs, readSettings, saveSettings } from "./settings.mjs";
import { isSettingName, normalizeValues } from "./settings-rules.mjs";
import { clearImages, readState, recordTest, resetStats } from "./state.mjs";
import { testModel } from "./test-model.mjs";
import { normalizeRelayURL, originOf } from "./urls.mjs";
import { DEFAULT_VISION_PROMPT } from "./vision.mjs";

/**
 * 设置面板的后端接口。每个操作是一个函数：收到一份 JSON，返回一份 JSON。
 * 面板里改了还没保存的值（草稿）会随「测试」「列出模型」一起提交，盖在已保存的设置上使用，
 * 所以可以先试、试好了再保存。密钥只进不出：接口永远不会把已保存的密钥发回面板。
 */

/** 各个操作最多等多少秒。浏览器等不到数据超过一分钟就会放弃，所以都要比 60 小 */
const WAIT = { test: 50, models: 15, draw: 55, balance: 8 };
const DRAW_PROMPT = "a baby penguin on an ice floe, flat illustration";
/** 版本号：打包时由 esbuild 换成 package.json 里的值（见 bundle-options.mjs）；直接运行源码（测试、本地预览）时没有，面板里显示「开发版」 */
const VERSION = typeof __SIRI_LLM_VERSION__ === "undefined" ? "" : __SIRI_LLM_VERSION__;

/** 请求有问题（令牌不对、内容不合规矩）。message 直接给用户看，status 是 HTTP 状态码 */
export class ApiError extends Error {
	constructor(message, status = 400) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}

/**
 * 配置错误的说明里带着模块参数名，如「Grok 的密钥（GrokKey）没填」。在面板里这个括号没用，去掉。
 * 括号用 Unicode 转义写，保证打包后的脚本全是 ASCII。
 * @param {string} text 错误说明
 * @returns {string} 去掉括号里参数名的说明
 */
const plain = text => text.replace(/\uff08[A-Za-z]+\uff09/g, "");

/** 每个参数的默认值（来自模块参数表） */
const DEFAULTS = { ...Object.fromEntries(ARGUMENTS.map(({ name, value }) => [name, value])), ...MODE_DEFAULTS };
for (const id of Object.keys(SCENES)) for (const field of SCENE_FIELDS) DEFAULTS[id + field] ??= "";
/** 存密钥的那些参数：值不会出现在任何响应里 */
const SECRET_NAMES = new Set(Object.values(PROVIDERS).map(({ arg }) => `${arg}Key`));

/**
 * 给前端用的服务商清单。
 * @returns {{id:string,label:string,arg:string,model:string,relay:boolean,balance:boolean,image:{model:string}|null,search:{blocksImage:boolean,note:string}|null,reasoning:{default:string,options:string[]}|null}[]} 服务商
 */
const describeProviders = () =>
	Object.entries(PROVIDERS).map(([id, { label, arg, model, image, serverTools, searchBlocksImage, searchNote }]) => ({
		id,
		label,
		arg,
		model,
		relay: id === "relay",
		balance: supportsBalance({ provider: id }),
		image: image ? { model: image.model } : null,
		search: serverTools ? { blocksImage: searchBlocksImage === true, note: searchNote ?? "" } : null,
		reasoning: PROVIDER_REASONING[id] ?? null,
	}));

/**
 * 把配置的结果整理成给前端看的一小段（不含密钥）。
 * @param {object} cfg resolveConfig 的结果
 * @param {object|null} image resolveImageConfig 的结果（对话配置不完整时 cfg 里没有它，所以单独传）
 * @returns {{ok:boolean,error?:string,label?:string,model?:string,image:null|{ok:boolean,label?:string,model?:string,error?:string}}} 概况
 */
function summarize(cfg, image) {
	return {
		ok: cfg.ok,
		...(cfg.ok ? {} : { error: plain(cfg.error) }),
		label: cfg.label,
		model: cfg.model,
		image: image === null ? null : image.ok ? { ok: true, label: image.label, model: image.model } : { ok: false, error: plain(image.error) },
	};
}

function routeErrors(args) {
	const errors = {};
	for (const id of Object.keys(SCENES)) {
		if (!hasOverrides(args, id)) continue;
		const cfg = sceneConfig({ ...args, QuickMode: "balanced" }, id, { text: args[id + "Search"] === "auto" ? "新闻" : "", feature: id === "Vision" ? "vision" : id === "Compose" ? "compose" : "chat" });
		if (!cfg.ok) errors[id] = plain(cfg.error);
		else if (id === "Draw" && ["force", "auto"].includes(args.DrawSearch)) errors[id] = "绘图需要使用出图工具，请关闭此场景的联网。";
		else if (id === "Vision" && !cfg.vision) errors[id] = "该模型不能识图。";
		else if (args[id + "Search"] === "auto" && !PROVIDERS[cfg.provider]?.serverTools?.(cfg.model)?.length) errors[id] = "当前模型不支持自动联网。";
	}
	const fallback = resolveFallbackConfig(args);
	if (fallback && !fallback.ok) errors.Fallback = plain(fallback.error);
	const image = resolveImageConfig(args);
	if (image && !image.ok) errors.Image = plain(image.error);
	return errors;
}

/**
 * 面板需要的全部信息：当前生效的设置（密钥只给遮蔽后的样子）、服务商清单、内置提示词、运行状态。
 * @returns {object} 一份 JSON
 */
export function buildView() {
	const args = loadArgs();
	const cfg = resolveConfig(args);
	const features = describeFeatures(args);
	const state = readState();
	const values = {};
	const secrets = {};
	for (const [name, value] of Object.entries(DEFAULTS)) {
		if (SECRET_NAMES.has(name)) {
			const key = (args[name] ?? "").replace(/^Bearer\s+/i, "");
			// 只给前端「有没有填」和遮住的样子；太短的密钥连遮住的样子也不给
			secrets[name] = key ? { hint: key.length > 12 ? maskKey(key) : "" } : null;
		} else {
			values[name] = args[name] ?? value;
		}
	}
	// 别名和大小写规范成面板里下拉选项的写法
	values.Provider = resolveProviderName(args.Provider || DEFAULT_PROVIDER) ?? values.Provider;
	values.ImageProvider = resolveProviderName(args.ImageProvider ?? "") ?? values.ImageProvider;
	values.VisionProvider = resolveProviderName(args.VisionProvider ?? "") ?? values.VisionProvider;
	values.ComposeProvider = resolveProviderName(args.ComposeProvider ?? "") ?? values.ComposeProvider;
	const fbRaw = (args.FallbackProvider ?? "").trim();
	values.FallbackProvider = /^(?:qianwen|\u5343\u95ee)$/i.test(fbRaw) ? "qianwen" : (resolveProviderName(fbRaw) ?? values.FallbackProvider);
	const format = String(values.RelayFormat ?? "").toLowerCase();
	values.RelayFormat = format === "claude" ? "anthropic" : format || "openai";
	const effort = String(args.ReasoningEffort || args.OpenAIReasoningEffort || "").toLowerCase();
	values.ReasoningEffort = REASONING_EFFORTS.includes(effort) ? effort : (PROVIDER_REASONING[values.Provider]?.default ?? DEFAULT_OPENAI_REASONING_EFFORT);
	// 开关统一成 1 / 0（接管项与口令没填、填空都是打开；联网搜索只有填 1 才是打开）
	for (const item of features) values[item.arg] = item.enabled ? "1" : "0";
	values.WebSearch = args.WebSearch === "1" ? "1" : "0";
	values.EnableDirectives = args.EnableDirectives === "0" ? "0" : "1";
	values.ShowModelTag = args.ShowModelTag === "1" ? "1" : "0";
	// 自定义服务商：编号清单和每一份的设置；密钥和上面一样，只给「有没有填」和遮住的样子
	const customIds = parseIds(args.CustomIds);
	values.CustomIds = customIds.join(",");
	for (const id of customIds) {
		for (const field of CUSTOM_FIELDS) {
			const name = customName(id, field);
			if (field === "Key") {
				const key = (args[name] ?? "").replace(/^Bearer\s+/i, "");
				secrets[name] = key ? { hint: key.length > 12 ? maskKey(key) : "" } : null;
			} else values[name] = args[name] ?? "";
		}
	}

	const balance = cfg.ok ? cachedBalance(cfg) : undefined;
	const test = state.test?.provider === cfg.provider && state.test?.model === cfg.model ? state.test : null;
	const records = Array.isArray(state.history) ? state.history : [];
	const finished = records.filter(entry => entry.ok === true && typeof entry.ms === "number");
	const total = (state.ok ?? 0) + (state.fail ?? 0);
	const nowDate = new Date();
	const todayKey = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}-${String(nowDate.getDate()).padStart(2, "0")}`;
	const emptyUsage = { input: 0, output: 0, reasoning: 0, total: 0 };
	const todayUsage = state.today?.day === todayKey ? { input: state.today.input ?? 0, output: state.today.output ?? 0, reasoning: state.today.reasoning ?? 0, total: state.today.total ?? 0 } : emptyUsage;
	const totalUsage = state.usage ? { input: state.usage.input ?? 0, output: state.usage.output ?? 0, reasoning: state.usage.reasoning ?? 0, total: state.usage.total ?? 0 } : emptyUsage;
	const stats = {
		ok: state.ok ?? 0,
		fail: state.fail ?? 0,
		passed: state.passed ?? 0,
		total,
		rate: total ? Math.round(((state.ok ?? 0) / total) * 100) : null,
		average: finished.length ? `${(finished.reduce((sum, entry) => sum + entry.ms, 0) / finished.length / 1000).toFixed(1)} 秒` : "",
		today: todayUsage,
		usage: totalUsage,
	};
	return {
		ok: true,
		version: VERSION, icons: ICONS,
		scenes: SCENES, sceneFields: SCENE_FIELDS, sceneStats: state.scenes || {},
		issues: routeErrors(args), native: isNative(args),
		values,
		secrets,
		saved: Object.keys(readSettings()),
		providers: describeProviders(),
		builtin: { plain: defaultSystemPrompt(false), draw: defaultSystemPrompt(true), compose: DEFAULT_COMPOSE_PROMPT, vision: DEFAULT_VISION_PROMPT },
		limits: { timeout: TIMEOUT, custom: MAX_CUSTOM },
		defaults: { userAgent: USER_AGENT, entryUrl: `https://${OAUTH_HOST}${ENTRY_PATH}` },
		formats: FORMATS,
		customFields: CUSTOM_FIELDS,
		templates: TEMPLATES,
		features,
		stats,
		history: records.map(describeEntry),
		config: summarize(cfg, resolveImageConfig(args)),
		status: {
			test: test ? describeTest(test) : "",
			testOk: test ? test.ok : null,
			balance: balance ?? null,
			balanceSupported: cfg.ok && supportsBalance(cfg),
			accountName: describeAccount(cfg, balance),
		},
	};
}

/**
 * 防止把已保存的中转 / 自定义服务商密钥在更换域名时静默发往新地址：
 * 当地址从已有来源更换到另一个不同源（协议/域名/端口不同），且本次提交既没有更新也没有移除对应密钥时，拒绝操作。
 * @param {Record<string, string>} current 当前已生效的参数
 * @param {Record<string, string>} incoming 本次提交的变更（草稿或保存项）
 * @param {string[]} [remove] 本次要移除的参数名
 */
function guardCrossOriginKeys(current, incoming, remove = []) {
	const check = (urlField, keyField, label) => {
		if (!Object.hasOwn(incoming, urlField)) return;
		const oldOrigin = originOf(normalizeRelayURL(current[urlField] ?? ""));
		const newOrigin = originOf(normalizeRelayURL(incoming[urlField] ?? ""));
		if (!oldOrigin || !newOrigin || oldOrigin === newOrigin) return;
		const hasOldKey = Boolean((current[keyField] ?? "").replace(/^Bearer\s+/i, "").trim());
		if (!hasOldKey) return;
		if (Object.hasOwn(incoming, keyField) || remove.includes(keyField)) return;
		throw new ApiError(`更换${label}域名时，为防止旧密钥发送到新地址，请重新填写密钥或先清除旧密钥。`);
	};
	check("RelayURL", "RelayKey", "中转地址");
	for (const name of Object.keys(incoming)) {
		const parsed = parseCustomName(name);
		if (parsed?.field === "URL") check(name, customName(parsed.id, "Key"), "自定义服务商地址");
	}
}

/**
 * 把面板里还没保存的修改盖在当前设置上，得到「现在保存会是什么样」的参数。
 * @param {unknown} values 草稿：名称 → 用户填的文字
 * @returns {Record<string, string>} 参数
 * @throws {ApiError} 草稿里有不合规矩的值时
 */
function draftArgs(values) {
	const { values: clean, errors } = normalizeValues(values ?? {});
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	const current = loadArgs();
	guardCrossOriginKeys(current, clean);
	return { ...current, ...clean };
}

/**
 * 列模型之前，给「必填但还没填的模型名」补一个占位。自建中转没有默认模型名，
 * 不补的话，用户想先看看有哪些模型再选，却被「模型名称没填」挡住了。
 * @param {Record<string, string>} args 参数
 * @returns {Record<string, string>} 补了占位的参数
 */
function withPlaceholderModels(args) {
	const patch = {};
	const chat = resolveProviderName(args.Provider || DEFAULT_PROVIDER);
	const customId = chat && parseProviderId(chat);
	if (customId) {
		if (!args[customName(customId, "Model")]) patch[customName(customId, "Model")] = "-";
	} else if (chat && !PROVIDERS[chat].model && !args[`${PROVIDERS[chat].arg}Model`]) patch[`${PROVIDERS[chat].arg}Model`] = "-";
	const image = resolveProviderName(args.ImageProvider ?? "");
	const imageDefault = image && !parseProviderId(image) ? PROVIDERS[image].image?.model : "";
	if (image && !imageDefault && !args.ImageModel) patch.ImageModel = "-";
	for (const prefix of [...Object.keys(SCENES), "Fallback"]) {
		const raw = args[`${prefix}Provider`] ?? "";
		if (!raw || /^(?:qianwen|\u5343\u95ee)$/i.test(raw)) continue;
		const name = resolveProviderName(raw);
		const cid = name && parseProviderId(name);
		if (cid && !args[customName(cid, "Model")] && !args[`${prefix}Model`]) patch[`${prefix}Model`] = "-";
		else if (name && !cid && !PROVIDERS[name]?.model && !args[`${prefix}Model`]) patch[`${prefix}Model`] = "-";
	}
	return { ...args, ...patch };
}

/**
 * 保存设置。
 * @param {{set?:Record<string,string>,remove?:string[]}} body set 是改过的项；remove 是要删掉的项（删掉后这一项重新用模块参数）
 * @returns {object} 保存后的面板信息
 * @throws {ApiError} 有不合规矩的值时（一项都不保存）
 */
function save({ set = {}, remove = [] }) {
	const { values, errors } = normalizeValues(set);
	if (errors.length > 0) throw new ApiError(errors.map(item => item.error).join("\n"));
	if (!Array.isArray(remove) || remove.some(name => !isSettingName(name))) throw new ApiError("要恢复的设置项不对。");
	const current = loadArgs();
	guardCrossOriginKeys(current, values, remove);
	const next = { ...current, ...values };
	for (const key of remove) delete next[key];
	const deleted = parseIds(current.CustomIds).filter(id => !parseIds(next.CustomIds).includes(id));
	for (const id of [...Object.keys(SCENES), "Fallback", "Image"]) {
		const field = id + "Provider";
		if (!deleted.includes(parseProviderId(next[field]))) continue;
		// 删除服务商时清掉对应模型与覆盖项，避免残留在其它服务商的请求中。
		for (const key of Object.hasOwn(SCENES, id) ? SCENE_FIELDS : ["Provider", "Model"]) {
			if (next[id + key]) values[id + key] = next[id + key] = "";
		}
	}
	const issues = routeErrors(next);
	for (const [id, error] of Object.entries(issues)) {
		if (Object.hasOwn(SCENES, id) && ["Provider", "Model", "Effort", "Search"].some(field => Object.hasOwn(values, id + field) && values[id + field])) {
			throw new ApiError(SCENES[id] + " · " + error);
		}
	}
	try { saveSettings({ set: values, remove }); }
	catch { throw new ApiError("保存失败，无法确认本地存储写入结果，请检查空间后重试。", 500); }
	return buildView();
}

/**
 * 用草稿里的设置问模型一句话，并记下结果（Surge 里的面板也会显示）。
 * @param {{values?:object,prompt?:string}} body values 是草稿；prompt 是要问的话，不填就问 pong
 * @returns {Promise<object>} { ok, label, model, ms, reply | error }
 */
async function test({ values, prompt, scene }) {
	const args = draftArgs(values);
	if (scene && !Object.hasOwn(SCENES, scene)) throw new ApiError("场景无效。");
	const cfg = scene ? sceneConfig(args, scene, { text: prompt || "", feature: scene === "Vision" ? "vision" : scene === "Compose" ? "compose" : "chat" }) : resolveConfig(args);
	if (scene === "Vision" && cfg.ok && !cfg.vision) return { ok: false, error: "该模型不能识图。" };
	if (!cfg.ok) return { ok: false, error: plain(cfg.error) };
	const text = typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "";
	const { reply, ...result } = await testModel(cfg, { scene, ...(text && { text }), timeout: Math.min(cfg.timeout, WAIT.test) });
	if (!scene) recordTest(result);
	return { ok: result.ok, label: cfg.label, model: result.actualModel || cfg.model, ...(scene && { effort: cfg.effort, search: result.searched ? "已联网" : cfg.search ? "未确认联网" : "不联网" }), ms: result.ms, ...(result.ok ? { reply } : { error: result.error }) };
}

/**
 * 向服务商要模型列表，让面板里可以直接选。
 * @param {{values?:object,target?:"chat"|"image"}} body values 是草稿；target 是给对话还是给绘图选
 * @returns {Promise<object>} { ok, models, hidden } 或 { ok: false, error }。选对话模型时，名字看起来不是对话的（嵌入、语音、画图……）放在 hidden 里，其余在 models 里；选绘图模型时全在 models 里
 */
async function models({ values, target }) {
	const args = withPlaceholderModels(draftArgs(values));
	let source;
	if (target === "image") {
		const image = resolveImageConfig(args);
		if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
		if (!image.ok) return { ok: false, error: plain(image.error) };
		// 画图接口是 OpenAI 风格的，列模型也用 OpenAI 的写法
		source = { ...image, format: "openai", ...(args.Policy && { policy: args.Policy }) };
	} else if (Object.hasOwn(SCENES, target)) {
		source = sceneConfig({ ...args, [target + "Effort"]: "", [target + "Search"]: "off" }, target);
		if (!source.ok) return { ok: false, error: plain(source.error) };
	} else if (target === "vision" || target === "compose") {
		source = resolveFeatureConfig(args, target);
		if (!source.ok) return { ok: false, error: plain(source.error) };
	} else if (target === "fallback") {
		const fb = resolveFallbackConfig(args);
		if (!fb || fb.kind === "qianwen") return { ok: false, error: "当前兜底不是自定义/第三方模型服务商。" };
		if (!fb.ok) return { ok: false, error: plain(fb.error) };
		source = fb;
	} else {
		source = resolveConfig(args);
		if (!source.ok) return { ok: false, error: plain(source.error) };
	}
	try {
		const all = await listModels(source, { timeout: WAIT.models });
		return target === "image" ? { ok: true, models: all, hidden: [] } : { ok: true, models: all.filter(isChatModel), hidden: all.filter(id => !isChatModel(id)) };
	} catch (error) {
		return { ok: false, error: failureText(error) };
	}
}

/**
 * 用草稿里的设置画一张图（测试绘图）。
 * @param {{values?:object,prompt?:string}} body values 是草稿；prompt 是画图的描述，不填就画一只小企鹅
 * @returns {Promise<object>} { ok, label, model, ms, mime, width, height, size, b64 | error }
 */
async function draw({ values, prompt }) {
	const args = draftArgs(values);
	const image = resolveImageConfig(args);
	if (!image) return { ok: false, error: "还没有选绘图的服务商。" };
	if (!image.ok) return { ok: false, error: plain(image.error) };
	const text = (typeof prompt === "string" ? prompt.trim().slice(0, 2000) : "") || DRAW_PROMPT;
	const started = Date.now();
	const base = { label: image.label, model: image.model };
	try {
		const bytes = await generateImage(image, text, { timeout: WAIT.draw, ...(args.Policy && { policy: args.Policy }) });
		// 和 Siri 里画图走同样的检查，面板上能看到的才是真正能用的
		const info = inspectImage(bytes);
		return { ok: true, ...base, ms: Date.now() - started, mime: info.mime, width: info.width, height: info.height, size: bytes.length, b64: bytesToBase64(bytes) };
	} catch (error) {
		return { ok: false, ...base, ms: Date.now() - started, error: failureText(error) };
	}
}

/**
 * 重新查一次余额（忽略缓存）。
 * @returns {Promise<{ok:true,balance:string|null,accountName?:string}>} balance 为 null 表示这家查不了或没查到
 */
async function balance() {
	const cfg = resolveConfig(loadArgs());
	if (!cfg.ok || !supportsBalance(cfg)) return { ok: true, balance: null };
	const text = await getBalance(cfg, { force: true, timeout: WAIT.balance });
	return { ok: true, balance: text ?? null, accountName: describeAccount(cfg, text) };
}

const ACTIONS = {
	state: () => buildView(),
	save,
	test,
	models,
	draw,
	balance,
	/** 清掉面板里保存的设置，改回用模块参数（自定义服务商没有模块参数可退，保留） */
	reset: () => {
		clearSettings({ keepCustom: true });
		return buildView();
	},
	/** 清除累计次数、最近一次请求和测试结果 */
	"clear-stats": () => {
		resetStats();
		return buildView();
	},
	"clear-data": ({ target }) => {
		if (target === "images") clearImages();
		else if (target === "sessions" || target === "photos") clearContext(target === "photos");
		else throw new ApiError("请指定清理内容。");
		return buildView();
	},
};

/** 面板能调用的全部操作名 */
export const ACTION_NAMES = Object.freeze(Object.keys(ACTIONS));

/**
 * 处理一次面板接口请求。
 * @param {string} action 操作名，如 save
 * @param {string|undefined} rawBody 请求体（JSON 文本）
 * @returns {Promise<object>} 响应内容（JSON）
 * @throws {ApiError} 操作不存在、请求体不是 JSON、值不合规矩时
 */
export async function handleApi(action, rawBody) {
	const handler = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined;
	if (!handler) throw new ApiError("没有这个操作。", 404);
	let body = {};
	if (rawBody) {
		try {
			body = JSON.parse(rawBody);
		} catch {
			throw new ApiError("提交的内容不是 JSON。");
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError("提交的内容格式不对。");
	}
	return handler(body);
}
