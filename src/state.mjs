import { Storage } from "./deps.mjs";
import { APP } from "./platform.mjs";
import { storageKey } from "./storage-keys.mjs";

/** 持久化键名：请求脚本写入，面板脚本读取（Surge 里不同脚本共享数据必须用同一个显式键名） */
const KEY = storageKey("SiriLLM");
/** 图片存在 SiriLLMImage_<id>，值是 { mime, b64 }；大图拆成几块，后面的块存在 SiriLLMImage_<id>_<序号>，值是 { b64 } */
const IMAGE_PREFIX = storageKey("SiriLLMImage_");
/** 每块 b64 的字符数（4 的倍数）。Surge 单个存储值最大 4MB，留足余量 */
export const CHUNK_CHARS = 3_000_000;
/** 一张图最多拆几块 */
export const MAX_CHUNKS = 4;
/** 本地最多留几张图、所有图加起来最多几块 */
const KEEP_IMAGES = 5;
const KEEP_CHUNKS = 6;
/** 请求记录最多留几条（设置面板的「最近请求」用） */
export const KEEP_HISTORY = 20;

/**
 * 读取已保存的状态。
 * @returns {{last?:object,test?:object,balance?:object,images?:{id:string,n:number}[],history?:object[],ok?:number,fail?:number,passed?:number}} 没有数据时是空对象
 */
export function readState() {
	const state = Storage.getItem(KEY, {});
	return state && typeof state === "object" ? state : {};
}

/**
 * 合并写入状态。
 * @param {object} patch 要更新的字段
 */
function patchState(patch) {
	return Storage.setItem(KEY, { ...readState(), ...patch });
}

/**
 * 把一条记录放到请求记录的最前面，只留最近的 KEEP_HISTORY 条。
 * @param {object[]|undefined} history 现有的记录
 * @param {object} entry 新记录
 * @returns {object[]} 新的记录列表
 */
const pushHistory = (history, entry) => [entry, ...(Array.isArray(history) ? history : [])].slice(0, KEEP_HISTORY);

/** 把毫秒时间戳格式化成 YYYY-MM-DD（本地日期，用于按天统计 Token） */
const dayOf = ts => {
	const d = new Date(ts);
	const pad = n => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** 累加一份 Token 用量 */
export const addUsage = (base, usage) => ({
	input: (base?.input ?? 0) + (usage.input ?? 0),
	output: (base?.output ?? 0) + (usage.output ?? 0),
	reasoning: (base?.reasoning ?? 0) + (usage.reasoning ?? 0),
	total: (base?.total ?? 0) + (usage.total ?? 0),
});

/**
 * 记录一次请求的结果，并累加成功 / 失败次数与 Token 用量。
 * @param {{ok:boolean,kind:"text"|"image",feature?:"chat"|"compose"|"vision",provider?:string,label?:string,model?:string,ms:number,chars:number,error?:string,usage?:{input:number,output:number,reasoning:number,total:number},fallback?:boolean,directive?:string}} result 本次结果
 */
export function recordRequest(result) {
	const state = readState();
	const now = Date.now();
	const entry = { ...result, t: now, error: result.error?.slice(0, 200) };
	const patch = {
		ok: (state.ok ?? 0) + (result.ok ? 1 : 0),
		fail: (state.fail ?? 0) + (result.ok ? 0 : 1),
		last: entry,
		history: pushHistory(state.history, entry),
	};
	if (result.scene) {
		const prev = state.scenes?.[result.scene];
		const entry = {
			count: (prev?.count ?? 0) + 1,
			success: (prev?.success ?? 0) + Number(result.ok),
			ms: (prev?.ms ?? 0) + (result.ms ?? 0),
			reported: (prev?.reported ?? 0) + Number(Boolean(result.usage)),
			tokens: (prev?.tokens ?? 0) + (result.usage?.total ?? 0),
		};
		patch.scenes = { ...state.scenes, [result.scene]: entry };
	}
	if (result.usage && result.usage.total > 0) {
		const day = dayOf(now);
		const prevToday = state.today?.day === day ? state.today : { day, input: 0, output: 0, reasoning: 0, total: 0 };
		patch.usage = addUsage(state.usage, result.usage);
		patch.today = { day, ...addUsage(prevToday, result.usage) };
	}
	if (patchState(patch) === false) throw new Error("本地存储拒绝写入。");
}

/**
 * 记录一次「原样交给千问」：这一类功能在设置里关掉了。不计入成功 / 失败，只累加放行次数并留一条记录。
 * @param {"chat"|"compose"|"vision"} feature 是哪一类功能的请求
 */
export function recordPass(feature) {
	const state = readState();
	patchState({ passed: (state.passed ?? 0) + 1, history: pushHistory(state.history, { pass: true, feature, t: Date.now() }) });
}

/**
 * 记录一次「测试模型」的结果（不计入累计次数）。只存这几项，模型的回答不存。
 * @param {{ok:boolean,ms:number,provider?:string,model?:string,error?:string}} result 测试结果
 */
export function recordTest({ ok, ms, provider, model, error }) {
	patchState({ test: { ok, ms, provider, model, t: Date.now(), error: error?.slice(0, 200) } });
}

/** 清除累计次数、放行次数、Token 统计、请求记录、最近一次请求和测试结果（余额缓存和已生成的图片不动） */
export function resetStats() {
	const result = patchState({ ok: 0, fail: 0, passed: 0, last: undefined, test: undefined, history: undefined, usage: undefined, today: undefined, scenes: undefined });
	const current = readState();
	if (result === false || current.history || current.usage || current.today || current.scenes || current.ok || current.fail || current.passed) throw new Error("统计清理失败，请重试。");
}

/**
 * 保存余额查询结果，用于一段时间内不重复请求。
 * @param {{id:string,text:string}} balance 余额文本与它属于哪个账号（服务商 + 密钥指纹）
 */
export function saveBalance(balance) {
	patchState({ balance: { ...balance, t: Date.now() } });
}

const chunkKey = (id, index) => `${IMAGE_PREFIX}${id}${index ? `_${index}` : ""}`;

/** 把图片按块存进 Surge 本地存储（有一块写失败就撤回已写的），再按张数和块数淘汰最旧的 */
export function saveImage({ id, mime, b64 }) {
	const parts = Math.max(1, Math.ceil(b64.length / CHUNK_CHARS));
	const written = [];
	try {
		for (let index = 0; index < parts; index++) {
			const key = chunkKey(id, index);
			const piece = b64.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS);
			written.push(key);
			if (Storage.setItem(key, index ? { b64: piece } : { mime, b64: piece, ...(parts > 1 && { parts }) }) === false) throw new Error(`图片没能写进 ${APP} 本地存储。`);
		}
	} catch (error) {
		for (const key of written) Storage.removeItem(key);
		throw error;
	}
	const kept = [...(readState().images ?? []).map(entry => (typeof entry === "string" ? { id: entry, n: 1 } : entry)), { id, n: parts }];
	let chunks = kept.reduce((sum, entry) => sum + entry.n, 0);
	while (kept.length > 1 && (kept.length > KEEP_IMAGES || chunks > KEEP_CHUNKS)) {
		const old = kept.shift();
		chunks -= old.n;
		for (let index = 0; index < old.n; index++) Storage.removeItem(chunkKey(old.id, index));
	}
	if (patchState({ images: kept }) === false || !readState().images?.some(item => item.id === id)) {
		for (const key of written) Storage.removeItem(key);
		throw new Error("图片索引写入失败。");
	}
}

/** 读回之前存的图片（把各块拼起来）；找不到、缺块或内容坏了返回 null */
export function loadImage(id) {
	const head = Storage.getItem(chunkKey(id, 0));
	const parts = head?.parts ?? 1;
	if (typeof head?.b64 !== "string" || !Number.isInteger(parts) || parts < 1 || parts > MAX_CHUNKS) return null;
	const pieces = [head.b64];
	for (let index = 1; index < parts; index++) {
		const piece = Storage.getItem(chunkKey(id, index))?.b64;
		if (typeof piece !== "string") return null;
		pieces.push(piece);
	}
	return { mime: head.mime, b64: pieces.join("") };
}

export function clearImages() {
	for (const item of readState().images ?? []) {
		const id = typeof item === "string" ? item : item.id;
		for (let i = 0; i < MAX_CHUNKS; i++) {
			const key = chunkKey(id, i);
			if (Storage.getItem(key) && (Storage.removeItem(key) === false || Storage.getItem(key))) throw new Error("部分绘图未能删除，请重试。");
		}
	}
	patchState({ images: [] });
	if (readState().images?.length) throw new Error("图片索引清理失败，请重试。");
}
