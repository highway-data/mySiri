/**
 * 设置面板的网页端程序。它在手机的浏览器里运行，不在 Surge 里运行。
 *
 * 页面把这个函数的源码（toString）原样放进 <script>，所以它必须自给自足：
 * 不能引用本文件以外的任何变量、函数或模块，源码里也不能出现 </script 和 <!--。
 * 界面一律用 textContent / 文本节点生成（见 h），不用 innerHTML：
 * 服务商返回的模型名、错误说明、模型的回答都是外面来的文字，不能当成网页代码。
 *
 * 界面是一个「应用壳」：手机上底部是标签栏，宽屏上左边是侧栏；六个页面——概览、模型、场景、提示词、接管、设置。
 * 只画当前这个页面的卡片；换页面不会丢失已经填的内容（它们都在 draft 里）。
 * 数据流：打开页面 → api("state") 取回当前设置 → 用户的修改先存进 draft（草稿）→
 * 「测试」「选择模型」把草稿一起交给 Surge 试用 → 点「保存」才真正写入。
 *
 * @param {{token:string,app?:string}} boot 页面启动时由服务端传入的信息（访问令牌；运行在哪个代理工具里，没传就当 Surge）
 */
export function client(boot) {
	"use strict";

	// 立即从地址栏和浏览器历史记录中抹掉 ?t=<token>，避免截屏或同步标签页暴露访问令牌
	try {
		if (typeof history !== "undefined" && typeof history.replaceState === "function" && typeof location !== "undefined" && location.search) {
			history.replaceState(null, "", location.pathname);
		}
	} catch {}

	const SEP = " · ";
	const SVG_NS = "http://www.w3.org/2000/svg";
	const app = document.getElementById("app");
	const layer = document.getElementById("layer");
	const tool = boot.app || "Surge";
	/** 面板之外的另一份配置：Surge 的模块参数、Loon 的插件参数、Stash 的覆写参数；Quantumult X 和 Shadowrocket 没有，退回内置默认值 */
	const source = {
		Surge: { name: "模块参数", reset: "改用 Surge 模块参数里填的值" },
		Loon: { name: "插件参数", reset: "改用 Loon 插件参数里填的值" },
		Stash: { name: "覆写参数", reset: "改用 Stash 覆写参数里填的值" },
	}[tool] || { name: "默认值", reset: "恢复成默认值" };

	/** 服务端的最新数据（设置、服务商清单、接管项、统计、请求记录、运行状态） */
	let view = null;
	/** 改过但还没保存的项：名称 → 文字。密钥项为空字符串表示「要清除」 */
	let draft = {};
	let saving = false;
	let toastTimer = 0;
	/** 只属于界面的临时状态 */
	const ui = { page: "overview", open: {}, promptMode: {}, testText: "", testResult: null, testBusy: false, drawText: "", drawResult: null, drawBusy: false, balanceBusy: false, sheet: null };

	/** 要当成元素属性（而不是网页标签属性）来设置的几项，它们的当前值和用户的操作有关 */
	const LIVE = new Set(["value", "disabled", "selected"]);

	/**
	 * 生成一个元素。子元素里的字符串一律变成文本节点（不会被当成网页代码）。
	 * @param {string} tag 标签名
	 * @param {object} [props] class、on 开头的事件、value / disabled / selected，其余都按网页标签属性设置；值为 null / false 的忽略
	 * @param {...unknown} kids 子元素或文字，可以嵌套数组
	 * @returns {HTMLElement} 元素
	 */
	const h = (tag, props, ...kids) => {
		const node = document.createElement(tag);
		for (const [name, value] of Object.entries(props || {})) {
			if (value === undefined || value === null || value === false) continue;
			if (name === "class") node.className = value;
			else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
			else if (LIVE.has(name)) node[name] = value;
			else node.setAttribute(name, value === true ? "" : String(value));
		}
		node.append(...kids.flat(Infinity).filter(kid => kid !== undefined && kid !== null && kid !== false));
		return node;
	};

	/** 生成一个 SVG 元素（图标、进度条）。页面的内容安全策略不让写 style 属性，所以样式都靠 class 和 SVG 自己的属性 */
	const svg = (tag, attrs, ...kids) => {
		const node = document.createElementNS(SVG_NS, tag);
		for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
		node.append(...kids);
		return node;
	};

	// ---------- 图标（线条风格，颜色跟随文字） ----------


	/** 画一个图标。size 是边长（像素） */
	const icon = (name, size) =>
		svg("svg", { viewBox: "0 0 24 24", width: size || 20, height: size || 20, fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", class: "ic" }, ...(view?.icons[name] || [["polygon", { points: "13 2 3 14 12 14 11 22 21 10 12 10 13 2" }]]).map(([tag, attrs]) => svg(tag, attrs)));

	/** 细长的进度条：宽度写成百分比，放在 SVG 的属性里 */
	const meter = (percent, tone) =>
		svg("svg", { width: "100%", height: 4, class: "meter", role: "img", "aria-label": "成功率 " + percent + "%" }, svg("rect", { class: "track", width: "100%", height: 4, rx: 2 }), svg("rect", { class: "fill " + tone, width: percent + "%", height: 4, rx: 2 }));

	/**
	 * 调用 Surge 里的接口。永远不会抛出：失败时返回 { ok: false, error }。
	 * @param {string} action 操作名
	 * @param {object} [body] 提交的内容
	 * @returns {Promise<object>} 接口返回的内容
	 */
	const api = async (action, body) => {
		try {
			const response = await fetch("api/" + action, {
				method: "POST",
				credentials: "omit",
				cache: "no-store",
				headers: { "Content-Type": "application/json", "X-Siri-Token": boot.token },
				body: JSON.stringify(body || {}),
			});
			const data = await response.json().catch(() => ({ ok: false, error: "返回的内容看不懂。" }));
			if (response.status === 401) {
				expire();
				return { ok: false, error: data.error || "链接已过期。" };
			}
			return data;
		} catch {
			return { ok: false, error: "连不上 " + tool + "。请确认 " + tool + " 正在运行。" };
		}
	};

	// ---------- 数据 ----------

	const saved = name => view.values[name] ?? "";
	const val = name => (Object.hasOwn(draft, name) ? draft[name] : saved(name));
	const isSecret = name => Object.hasOwn(view.secrets, name);
	// 自定义服务商：编号清单和每一项设置都在 values 里（名字的规则见 src/custom.mjs），草稿里改了的也算
	const fieldName = (id, field) => "Custom_" + id + "_" + field;
	const idsOf = read => read("CustomIds").split(",").filter(Boolean);
	const formatInfo = id => view.formats.find(item => item.id === id) || view.formats[0];
	/** 一份自定义服务商，整理成和内置服务商差不多的样子（read 决定读草稿 val 还是读已保存的 saved）。OpenAI 兼容和 Responses 格式的能画图 */
	const customItem = (id, read) => {
		const format = read(fieldName(id, "Format")) || "openai";
		return { id: "custom:" + id, cid: id, custom: true, label: read(fieldName(id, "Name")) || "未命名服务商", arg: "Custom_" + id + "_", model: "", format, image: format === "openai" || format === "responses" ? { model: "" } : null };
	};
	const providers = read => [...view.providers, ...idsOf(read).map(id => customItem(id, read))];
	/** Provider 还指着一份已经删掉的自定义服务商 */
	const missingItem = raw => ({ id: raw, label: "已删除的服务商", arg: "Missing_", model: "", missing: true, image: null });
	const pickProvider = (read, name) => providers(read).find(item => item.id === read(name)) || (read(name).startsWith("custom:") ? missingItem(read(name)) : null);
	const provider = () => pickProvider(val, "Provider") || view.providers[0];
	const savedProvider = () => pickProvider(saved, "Provider") || view.providers[0];
	const imageProvider = () => providers(val).find(item => item.id === val("ImageProvider")) || null;
	const keyName = item => item.arg + "Key";
	const modelName = item => item.arg + "Model";
	/** 密钥可以不填：自己搭的中转、自定义服务商 */
	const keyOptional = item => item.relay || item.custom;
	const seconds = ms => (ms / 1000).toFixed(1) + " 秒";
	/** 这一项接管现在是不是打开（含还没保存的修改） */
	const featureOn = item => val(item.arg) !== "0";
	const featureName = id => view.features.find(item => item.id === id)?.name || id;

	/**
	 * 记下一项修改。改回原来的值就不再算修改；密钥项留空表示不动。
	 * @param {string} name 设置项名称
	 * @param {string} value 现在填的文字
	 */
	const edit = (name, value) => {
		ui.trial = null;
		if (isSecret(name) ? value === "" : value === saved(name)) delete draft[name];
		else draft[name] = value;
		syncBar();
	};

	// ---------- 通用小部件 ----------

	const label = text => h("span", { class: "label" }, text);
	const grow = (...kids) => h("div", { class: "grow" }, ...kids);
	const foot = text => h("p", { class: "foot" }, text);
	const row = (...kids) => h("div", { class: "row" }, ...kids);
	const list = rows => h("div", { class: "list" }, rows.filter(Boolean));
	const staticRow = (title, value, tone) => row(label(title), h("span", { class: "value " + (tone || "") }, value));
	const wait = text => h("div", { class: "row wait" }, h("span", { class: "spin" }), text);
	const badge = (text, tone) => h("span", { class: "badge " + (tone || "") }, text);
	const readAttr = (selector, attr) => document.querySelector?.(selector)?.getAttribute(attr) || "";
	const brandIcons = (() => {
		const light = readAttr('link[rel="icon"][media*="light"]', "href") || readAttr('link[rel="icon"]', "href");
		const dark = readAttr('link[rel="icon"][media*="dark"]', "href") || light;
		return light ? { light, dark } : null;
	})();
	const picture = (pair, cls) =>
		h(
			"picture",
			{ class: cls },
			h("source", { media: "(prefers-color-scheme: dark)", srcset: pair.dark }),
			h("img", { src: pair.light, alt: "" }),
		);
	const MODEL_BUILTINS = new Set(["gemini", "openai", "claude", "grok", "deepseek"]);
	const MODEL_RULES = [
		["gemini", /gemini|gemma|imagen|veo|learnlm/i],
		["claude", /claude|anthropic/i],
		["grok", /grok|\bx\.ai\b|\bxai\b/i],
		["deepseek", /deepseek/i],
		["openai", /\bgpt|chatgpt|openai|\bo[134](?:[-_]|$)|dall-e/i],
	];
	const resolveModelKey = (item, config) => {
		if (item && !item.relay && !item.custom && !item.missing && MODEL_BUILTINS.has(item.id)) return item.id;
		const url = item?.relay ? saved("RelayURL") : item?.custom ? saved(fieldName(item.cid, "URL")) : "";
		const text = [config?.model, config?.label, item?.label, url].filter(Boolean).join(" ");
		for (const [key, pattern] of MODEL_RULES) {
			if (pattern.test(text)) return key;
		}
		return "generic";
	};
	const chip = (name, tone) => h("span", { class: "chip" + (tone ? " " + tone : ""), "data-icon": name }, icon(name, 22));
	const modelChip = (item, config) => {
		const key = resolveModelKey(item, config);
		return h("span", { class: "chip", "data-model": key }, icon("model_" + key, 33));
	};
	const linkButton = (text, onclick) => h("button", { type: "button", class: "link", onclick }, text);

	/** 按钮。primary 是主要操作（实心），danger 是危险操作（红色），small 是小号；加载转圈时附加 iconic 类让文字保持正中不跳动 */
	const button = ({ text, onclick, primary, danger, small, disabled, busy }) =>
		h("button", { type: "button", class: "btn" + (primary ? " primary" : "") + (danger ? " danger" : "") + (small ? " small" : "") + (busy ? " iconic" : ""), disabled: Boolean(disabled || busy), onclick }, busy ? h("span", { class: "spin" }) : null, text);

	/** 一行按钮 */
	const actionRow = (...buttons) => h("div", { class: "row actions" }, ...buttons);

	/** 卡片：标题 + 说明 + 右上角的操作；后面是任意内容 */
	const card = ({ title, hint, action }, ...body) => h("section", { class: "card" }, title ? h("div", { class: "card-head" }, grow(h("h2", {}, title), hint ? h("p", { class: "hint" }, hint) : null), action || null) : null, ...body);

	/** 卡片 + 一组行 + 底部说明 */
	const group = (title, rows, footer, hint) => card({ title, hint }, list(rows), footer ? foot(footer) : null);

	/** 一行输入框：左边是名称，右边填内容 */
	const textRow = ({ title, name, placeholder, numeric, after, onedit }) => {
		const input = h("input", {
			type: "text",
			"aria-label": title,
			value: val(name),
			placeholder,
			autocomplete: "off",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: "false",
			inputmode: numeric ? "numeric" : null,
			enterkeyhint: "done",
			oninput: () => {
				edit(name, input.value);
				onedit?.(input.value);
			},
		});
		return row(h("span", { class: "label", onclick: () => input.focus() }, title), input, after);
	};

	/** 密钥输入框：已保存的密钥只显示遮住的样子，留空表示不改；输入的内容在界面上用圆点遮住 */
	const secretRow = (title, item) => {
		const name = keyName(item);
		const info = view.secrets[name];
		const clearing = Object.hasOwn(draft, name) && draft[name] === "";
		let hint = keyOptional(item) ? "没有可以留空" : "必填";
		if (info) hint = "已填写" + (info.hint ? " " + info.hint : "");
		if (clearing) hint = "保存后会清除";
		const input = h("input", {
			type: "text",
			"aria-label": title,
			class: "secret",
			value: Object.hasOwn(draft, name) ? draft[name] : "",
			placeholder: hint,
			autocomplete: "off",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: "false",
			enterkeyhint: "done",
			oninput: () => edit(name, input.value),
		});
		return row(h("span", { class: "label", onclick: () => input.focus() }, title), input);
	};

	/** 「清除密钥」按钮：只在这把密钥已经保存、而且这次还没动它的时候出现 */
	const clearKeyRow = (item, cardId) =>
		view.secrets[keyName(item)] && !Object.hasOwn(draft, keyName(item))
			? actionRow(
					button({
						text: "清除密钥",
						small: true,
						danger: true,
						onclick: () => {
							draft[keyName(item)] = "";
							syncBar();
							renderOne(cardId);
						},
					}),
				)
			: null;

	/** 下拉选择：点一下弹出系统自带的选择器 */
	const selectRow = ({ title, name, options, fallback, after, intercept }) => {
		const original = val(name) || fallback || "";
		const choices = options.some(option => option.value === original) ? options : [...options, { value: original, label: original }];
		const select = h(
			"select",
			{
				"aria-label": title,
				onchange: () => {
					// intercept 返回 true：选的这一项不是一个值（比如「添加服务商」），做它自己的事，下拉框退回原来的选择
					if (intercept?.(select.value)) {
						select.value = original;
						return;
					}
					edit(name, select.value);
					after();
				},
			},
			choices.map(option => h("option", { value: option.value, selected: option.value === original }, option.label)),
		);
		return h("div", { class: "row chevron" }, label(title), h("span", { class: "value" }, choices.find(option => option.value === original).label), select);
	};

	/** 分段选择（两三个选项） */
	const segmented = (options, current, onpick) =>
		h(
			"div",
			{ class: "segmented", role: "group" },
			options.map(option => h("button", { type: "button", "aria-pressed": option.value === current ? "true" : "false", onclick: () => onpick(option.value) }, option.label)),
		);

	/** 整行宽的多行输入框 */
	const areaRow = ({ title, hint, value, placeholder, readonly, rows, oninput }) =>
		h("div", { class: "row block" }, title ? h("p", { class: "sublabel" }, title) : null, h("textarea", { value, placeholder, rows, readonly: readonly ? true : null, spellcheck: "false", autocapitalize: "off", autocorrect: "off", "aria-label": title || null, oninput }), hint ? h("p", { class: "hint" }, hint) : null);

	/** 测试结果：第一行是状态，下面是内容 */
	const resultRow = ({ ok, meta, body, image }) =>
		h("div", { class: "row block result " + (ok ? "good" : "bad") }, h("div", { class: "meta" }, meta), body ? h("div", { class: "reply" }, body) : null, image ? h("img", { src: image, alt: "测试画出的图片" }) : null);

	/** 开关：点一下在打开和关闭之间切换 */
	const switchControl = (on, name, onchange) =>
		h("button", { type: "button", class: "switch", role: "switch", "aria-checked": on ? "true" : "false", "aria-label": name, onclick: () => onchange(!on) }, h("span", { class: "knob" }));

	/** 自定义的确认框：比浏览器自带的 confirm 好看，也不会写着「某某网站显示」。返回 Promise<boolean> */
	const ask = (title, message, options) =>
		new Promise(resolve => {
			const { confirm, danger } = { confirm: "确定", danger: false, ...options };
			const finish = answer => {
				mask.remove();
				resolve(answer);
			};
			const mask = h(
				"div",
				{
					class: "mask center",
					onclick: event => {
						if (event.target === mask) finish(false);
					},
				},
				h("div", { class: "dialog", role: "alertdialog", "aria-label": title }, h("h3", {}, title), h("p", {}, message), h("div", { class: "actions" }, button({ text: "取消", onclick: () => finish(false) }), button({ text: confirm, primary: !danger, danger, onclick: () => finish(true) }))),
			);
			layer.append(mask);
		});

	// ---------- 概览页 ----------

	/** 一类请求在界面上用的图标 */
	const FEATURE_ICON = { chat: "message", compose: "pen", vision: "eye", account: "user" };

	/** 测试结果（概览和模型页共用） */
	const testResultRow = result => {
		const meta = [result.ok ? "成功" : "失败", result.ms === undefined ? "" : seconds(result.ms), result.label ? result.label + SEP + result.model : ""].filter(Boolean).join(SEP);
		return resultRow({ ok: result.ok, meta, body: result.ok ? result.reply || "（模型没有返回内容）" : result.error });
	};

	const heroCard = () => {
		const { config, status } = view;
		const item = savedProvider();
		const key = view.secrets[keyName(item)];
		const blank = item.relay ? "未填写（中转可以不填）" : item.custom ? "未填写（可以不填）" : "未填写";
		const warnings = Object.entries(view.issues).map(([id, error]) => (view.scenes[id] || (id === "Fallback" ? "备用模型" : "绘图")) + " · " + error);
		const ready = config.ok && !warnings.length;
		const rows = item.missing ? [] : [staticRow("密钥", key ? "已填写" + (key.hint ? " " + key.hint : "") : blank, key || keyOptional(item) ? "" : "bad")];
		if (status.balanceSupported) rows.push(row(label("余额"), h("span", { class: "value" }, ui.balanceBusy ? "查询中……" : status.balance || "查不到"), linkButton("刷新", refreshBalance)));
		rows.push(staticRow("设置页账号名", status.accountName));
		rows.push(staticRow("绘图", config.image ? (config.image.ok ? config.image.label + SEP + config.image.model : config.image.error) : "未启用", config.image && !config.image.ok ? "bad" : ""));
		if (status.test) rows.push(staticRow("最近测试", status.test, status.testOk ? "good" : "bad"));
		return card(
			{},
			h("div", { class: "hero" }, modelChip(item, config), grow(h("p", { class: "eyebrow" }, config.label || "还没选好服务商"), h("p", { class: "big" }, config.model || "没有模型")), badge(view.native ? "已暂停" : ready ? "已就绪" : "未配置", ready && !view.native ? "good" : "bad")),
			ready ? null : h("div", { class: "banner bad" }, icon("alert", 18), h("span", {}, [config.error, ...warnings].filter(Boolean).join(" / "))),
			list(rows),
			actionRow(button({ text: "测试连接", primary: true, busy: ui.testBusy, onclick: runTest }), button({ text: "模型设置", onclick: () => go("models") })),
			ui.testBusy ? wait("正在等待模型回答，最多 50 秒。") : ui.testResult ? testResultRow(ui.testResult) : null,
		);
	};

	const tile = (name, value, note, extra) => h("div", { class: "tile" }, h("p", { class: "k" }, name), h("p", { class: "v" }, value), extra || null, h("p", { class: "s" }, note));

	const formatTokens = n => (!n ? "0" : n >= 1_000_000 ? (n / 1_000_000).toFixed(2) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));

	const statsCard = () => {
		const { stats, status } = view;
		const rate = stats.rate;
		const today = stats.today || { input: 0, output: 0, reasoning: 0, total: 0 };
		const totalU = stats.usage || { input: 0, output: 0, reasoning: 0, total: 0 };
		const todayNote = today.total ? (today.reasoning ? "含思考 " + formatTokens(today.reasoning) + SEP : "") + "入 " + formatTokens(today.input) + " / 出 " + formatTokens(today.output) : "今天还没有 Token 消耗";
		const totalNote = totalU.total ? (totalU.reasoning ? "累计思考 " + formatTokens(totalU.reasoning) : "入 " + formatTokens(totalU.input) + " / 出 " + formatTokens(totalU.output)) : "清除统计会一并归零";
		return card(
			{ title: "数据" },
			h(
				"div",
				{ class: "stats" },
				tile("成功率", rate === null ? "—" : rate + "%", stats.total ? "成功 " + stats.ok + " 次" + SEP + "失败 " + stats.fail + " 次" : "还没有请求", rate === null ? null : meter(rate, rate >= 90 ? "good" : rate >= 60 ? "warn" : "bad")),
				tile("请求", String(stats.total), "原样交给千问 " + stats.passed + " 次"),
				tile("今日 Token", today.total ? formatTokens(today.total) : "—", todayNote),
				tile("累计 Token", totalU.total ? formatTokens(totalU.total) : "—", totalNote),
				tile("余额", status.balance || "—", status.balanceSupported ? "在上面可以刷新" : "这家服务商查不了"),
				tile("平均耗时", stats.average || "—", "最近成功的请求"),
			),
		);
	};

	const takeoverCard = () =>
		card(
			{ title: "接管状态", action: linkButton("管理", () => go("features")) },
			list(view.features.map(item => row(chip(FEATURE_ICON[item.id], item.enabled ? "" : "muted"), grow(label(item.name)), badge(view.native ? "已暂停" : item.enabled ? "已开启" : "已关闭", item.enabled && !view.native ? "good" : "")))),
		);

	const logRow = entry => {
		const tone = entry.pass ? "muted" : entry.ok ? "good" : "bad";
		const name = (view.scenes[entry.scene] || featureName(entry.feature)) + (!entry.scene && entry.kind === "image" ? SEP + "绘图" : "") + (entry.directive ? SEP + entry.directive : "");
		const tok = entry.usage?.total ? formatTokens(entry.usage.total) + " tok" + (entry.usage.reasoning ? "（思考 " + formatTokens(entry.usage.reasoning) + "）" : "") : "";
		const detail = entry.pass ? [entry.when, "原样交给千问"] : [entry.when, entry.seconds, entry.chars ? entry.chars + " 字" : "", tok, entry.label && entry.scene ? entry.label : "", entry.model, entry.modelSource, entry.effort, entry.search && (entry.search === "已联网" ? entry.search : "联网" + entry.search), entry.fallbackReason, entry.failureType];
		return h(
			"div",
			{ class: "row log" },
			chip(FEATURE_ICON[entry.feature] || "message", tone),
			grow(h("p", { class: "l1" }, name), h("p", { class: "l2" }, detail.filter(Boolean).join(SEP)), entry.error ? h("p", { class: "err" }, entry.error) : null),
			badge(entry.pass ? "放行" : entry.fallback ? "兜底" : entry.ok ? "成功" : "失败", entry.fallback ? "warn" : tone),
		);
	};

	const historyCard = () => {
		const items = view.history.slice(0, 8);
		return card(
			{ title: "最近请求", hint: items.length ? "最近 " + items.length + " 条" : "", action: items.length ? linkButton("清除", clearStats) : null },
			items.length ? list(items.map(logRow)) : h("div", { class: "empty" }, h("p", { class: "t" }, "还没有请求"), h("p", {}, "用 Siri、写作工具或视觉智能问一次，这里就会有记录。")),
		);
	};

	// ---------- 模型页 ----------

	const ADD = "__add__";
	const MODEL_HINT = "";

	/** 下拉框里要有的选项：内置的和自定义的；当前值指着一份已经删掉的自定义服务商时，补一项「已删除」，免得显示成一串编号 */
	const providerOptions = (name, first) => {
		const raw = val(name);
		const options = [...first, ...providers(val).filter(entry => name !== "ImageProvider" || entry.image).map(entry => ({ value: entry.id, label: entry.label }))];
		if (raw.startsWith("custom:") && !options.some(option => option.value === raw)) options.push({ value: raw, label: "（已删除，请重选）" });
		return options;
	};

	/** 对话用的服务商下拉框：最后一项「添加服务商」不是一个值，点它会弹出模板列表 */
	const providerRow = () =>
		selectRow({
			title: "服务商",
			name: "Provider",
			options: [...providerOptions("Provider", []), { value: ADD, label: "+ 添加服务商……" }],
			after: renderPage,
			intercept: value => {
				if (value !== ADD) return false;
				openTemplates();
				return true;
			},
		});

	/** 一份自定义服务商的卡片：名称、接口格式、地址、模型、密钥，高级选项折叠着，最后是删除 */
	const customCard = item => {
		const id = item.cid;
		const field = name => fieldName(id, name);
		const info = formatInfo(item.format);
		const open = Boolean(ui.open["adv:" + id]);
		const changed = ["Vision", "UserAgent", "Headers", "Body", "TokensField"].filter(name => val(field(name)) && val(field(name)) !== "auto").length;
		const toggleAdvanced = () => {
			ui.open["adv:" + id] = !open;
			renderOne("model");
		};
		// 改名字时，上面服务商下拉框里的名字跟着变（原地改文字，不重画整张卡片，免得输入框丢了焦点）
		const picker = providerRow();
		const shown = picker.querySelector(".value");
		const entry = [...picker.querySelector("select").children].find(option => option.value === item.id);
		const rename = text => {
			shown.textContent = text.trim() || "未命名服务商";
			entry.textContent = text.trim() || "未命名服务商";
		};
		const rows = [
			picker,
			textRow({ title: "名称", name: field("Name"), placeholder: "给它起个名字", onedit: rename }),
			selectRow({ title: "接口格式", name: field("Format"), options: view.formats.map(entry => ({ value: entry.id, label: entry.label })), fallback: "openai", after: () => renderOne("model") }),
			textRow({ title: "地址", name: field("URL"), placeholder: info.urlPlaceholder }),
			textRow({ title: info.modelTitle, name: field("Model"), placeholder: "必填", after: item.format === "azure" ? null : linkButton("选择", () => pickModel("chat")) }),
			secretRow("密钥", item),
			clearKeyRow(item, "model"),
			h(
				"div",
				{
					class: "row disclosure",
					role: "button",
					tabindex: "0",
					"aria-expanded": open ? "true" : "false",
					onclick: toggleAdvanced,
					onkeydown: event => {
						if (event.key !== "Enter" && event.key !== " ") return;
						event.preventDefault();
						toggleAdvanced();
					},
				},
				label("高级选项"),
				h("span", { class: "value" }, changed ? "已设置 " + changed + " 项" : "默认"),
				h("span", { class: "chev" }, icon("chevron", 18)),
			),
		];
		if (open) {
			rows.push(
				selectRow({
					title: "识图能力",
					name: field("Vision"),
					options: [
						{ value: "auto", label: "自动（按能识图处理）" },
						{ value: "yes", label: "能识图" },
						{ value: "no", label: "不能识图" },
					],
					fallback: "auto",
					after: () => renderOne("model"),
				}),
				textRow({ title: "User-Agent", name: field("UserAgent"), placeholder: view.defaults.userAgent }),
				areaRow({ title: "额外请求头", hint: "一行一个「名称: 值」，值只能是英文。", value: val(field("Headers")), placeholder: "HTTP-Referer: https://example.com\nX-Title: Siri", rows: 3, oninput: event => edit(field("Headers"), event.target.value) }),
				areaRow({ title: "额外请求体参数", hint: "写成 JSON 对象，会合并进每次请求，同名的以这里为准。\n推理模型想关掉思考，一般在这里加一个参数，具体看服务商的文档。", value: val(field("Body")), placeholder: '{"enable_thinking": false}', rows: 3, oninput: event => edit(field("Body"), event.target.value) }),
			);
			if (item.format === "openai" || item.format === "azure") {
				rows.push(
					selectRow({
						title: "长度字段",
						name: field("TokensField"),
						options: [
							{ value: "", label: "默认（max_tokens）" },
							{ value: "max_tokens", label: "max_tokens" },
							{ value: "max_completion_tokens", label: "max_completion_tokens" },
						],
						after: () => {},
					}),
				);
			}
		}
		rows.push(actionRow(button({ text: "删除这个服务商", small: true, danger: true, onclick: () => deleteCustom(id) })));
		return group("对话模型", rows, info.note + (open ? "\n「长度字段」只在设置了回答长度上限时才会用到。" : ""), MODEL_HINT);
	};

	const modelCard = () => {
		const item = provider();
		if (item.custom) return customCard(item);
		const rows = [providerRow()];
		if (item.missing) return group("对话模型", rows, "这个服务商已经删除了，请重新选一家。", MODEL_HINT);
		if (item.relay) {
			rows.push(textRow({ title: "地址", name: "RelayURL", placeholder: "https://example.com/v1" }));
			rows.push(
				row(
					label("接口格式"),
					segmented(
						[
							{ value: "openai", label: "OpenAI" },
							{ value: "anthropic", label: "Claude" },
						],
						val("RelayFormat") || "openai",
						pick => {
							edit("RelayFormat", pick);
							renderOne("model");
						},
					),
				),
			);
		}
		rows.push(textRow({ title: "模型", name: modelName(item), placeholder: item.model || "必填", after: linkButton("选择", () => pickModel("chat")) }));
		const effortLabels = {
			off: "关闭（off）",
			low: "低（low · Siri 推荐）",
			medium: "中（medium · 均衡）",
			high: "高（high · 深度推理）",
			xhigh: "极高（xhigh）",
			max: "最高（max）",
			auto: "默认（不传，由模型决定）",
		};
		if (item.reasoning) {
			rows.push(
				selectRow({
					title: "思考等级",
					name: "ReasoningEffort",
					options: item.reasoning.options.map(value => ({ value, label: effortLabels[value] || value })),
					fallback: item.reasoning.default,
					after: () => renderOne("model"),
				}),
			);
		}
		rows.push(secretRow("密钥", item), clearKeyRow(item, "model"));
		const note = item.relay
			? "自己搭的中转不需要密钥时，密钥可以留空。\n地址写到 /v1 为止，只写域名会自动补上 /v1。"
			: item.id === "openai"
				? "gpt-6.3-astra 自动走 Responses 接口（store: false）。\nSiri 对话建议选「低」或「中」；选高档位时建议在「设置」页把等待时间调到 90～110 秒。\n密钥在服务商的开发者平台创建，网页版订阅登录用不了。"
				: item.reasoning
					? "Siri 需等模型思考并写完才会显示，高思考档位建议把等待时间调到 90～110 秒。\n密钥在服务商的开发者平台创建，网页版订阅登录用不了。"
					: "密钥在服务商的开发者平台创建。\n网页版订阅的登录用不了。";
		return group("对话模型", rows, note, MODEL_HINT);
	};

	const testCard = () =>
		card(
			{ title: "测试连接", hint: "直接试用上方未保存的设置。" },
			list([
				areaRow({ value: ui.testText, placeholder: "问点什么，不填就问「只回复：pong」", rows: 2, oninput: event => (ui.testText = event.target.value) }),
				actionRow(button({ text: "发送测试", primary: true, busy: ui.testBusy, onclick: runTest })),
				ui.testBusy ? wait("正在等待模型回答，最多 50 秒。") : ui.testResult ? testResultRow(ui.testResult) : null,
			]),
			foot("会带上 Siri 对话的系统提示词。"),
		);

	const imageCard = () => {
		const item = imageProvider();
		const chat = provider();
		const rows = [selectRow({ title: "服务商", name: "ImageProvider", options: providerOptions("ImageProvider", [{ value: "", label: "不画图" }]), after: renderPage })];
		if (item) {
			rows.push(textRow({ title: "模型", name: "ImageModel", placeholder: item.image.model || "必填", after: linkButton("选择", () => pickModel("image")) }));
			if (item.id !== chat.id) rows.push(secretRow("密钥", item), clearKeyRow(item, "image"));
			rows.push(areaRow({ value: ui.drawText, placeholder: "画什么，不填就画一只小企鹅", rows: 2, oninput: event => (ui.drawText = event.target.value) }));
			rows.push(actionRow(button({ text: "画一张试试", primary: true, busy: ui.drawBusy, onclick: runDraw })));
			if (ui.drawBusy) rows.push(wait("正在等待画图，最多 55 秒。"));
			else if (ui.drawResult) {
				const result = ui.drawResult;
				const meta = [result.ok ? "成功" : "失败", result.ms === undefined ? "" : seconds(result.ms), result.label ? result.label + SEP + result.model : "", result.ok ? result.width + "×" + result.height + SEP + Math.round(result.size / 1024) + " KB" : ""].filter(Boolean).join(SEP);
				rows.push(resultRow({ ok: result.ok, meta, body: result.ok ? "" : result.error, image: result.ok ? "data:" + result.mime + ";base64," + result.b64 : null }));
			}
		}
		const same = item && item.id === chat.id ? "和对话用的是同一把密钥。\n" : "";
		const searching = item && searchOn() && provider().search?.blocksImage ? "当前服务商打开了联网搜索，这时不能画图。\n" : "";
		return group("绘图", rows, item ? searching + same + "对话模型需要支持工具调用，才能自己决定要不要画图。\n图片要小于 9 MB。" : "选一家，就能让 Siri 画图。\n画图和对话用同一家的密钥。");
	};

	// ---------- 按场景分模型 ----------

	// 场景页的编辑与模型页共用草稿，不复制服务商密钥。
	const effortNames = { low: "低", medium: "中", high: "高", max: "最高", xhigh: "极高", auto: "模型默认", off: "关闭" };
	const policyNames = { off: "不联网", auto: "自动联网", force: "强制联网" };
	const optionsOf = map => Object.entries(map).map(([value, label]) => ({ value, label }));
	const modes = { fast: "快速", balanced: "均衡", pro: "专业", native: "原生千问" };
	const modeCard = () => {
		const remaining = Number(saved("NativeUntil")) - Date.now();
		const timed = remaining > 0;
		clearTimeout(ui.timer);
		if (timed && typeof window !== "undefined") ui.timer = setTimeout(reloadStatus, Math.min(remaining + 100, 2147483647));
		const active = timed ? "native" : saved("QuickMode");
		const change = async (mode, minutes = 0) => {
			if (saving) return;
			saving = true;
			syncBar();
			const result = await api("save", { set: { QuickMode: mode, NativeUntil: minutes ? String(Date.now() + minutes * 60000) : "" } });
			saving = false;
			syncBar();
			if (!result.ok) return toast(result.error, "bad");
			view = result;
			renderAll();
			syncBar();
			toast(minutes ? "已临时切回千问" : "已切换到" + modes[mode]);
		};
		return card({ title: "快捷模式", hint: timed ? "将在 " + new Date(Number(saved("NativeUntil"))).toLocaleTimeString() + " 恢复" : { balanced: "按各场景的配置回答", fast: "优先低思考", pro: "优先高思考", native: "已暂停接管，选择其他模式恢复" }[active] },
			h("div", { class: "row modes" }, segmented(optionsOf(modes), active, mode => change(mode))),
			active !== "native" ? row(grow(label("临时用千问")), ...[10, 60].map(n => linkButton(n === 10 ? "10 分钟" : "1 小时", () => change(active, n)))) : null);
	};
	const routingCard = () => card({ title: "按场景分模型", action: linkButton("管理场景", () => go("scenes")) });
	const sceneStats = () => {
		const rows = Object.entries(view.scenes).flatMap(([id, name]) => {
			const item = view.sceneStats[id];
			if (!item) return [];
			const tokens = item.reported ? formatTokens(item.tokens) + (item.reported < item.count ? "*" : "") : "—";
			return [row(grow(label(name), h("p", { class: "hint" }, item.success + " / " + item.count + " 次成功")), h("span", { class: "value" }, tokens + " Token" + SEP + seconds(item.ms / item.count)))];
		});
		return rows.length ? group("场景用量", rows, "累计用量及每次平均耗时。* 表示部分请求未返回用量。") : null;
	};
	const toggleRow = (title, name, cardId) => row(grow(label(title)), switchControl(val(name) !== "0", title, next => {
		edit(name, next ? "1" : "0");
		renderOne(cardId);
	}));
	const sceneCard = () => {
		const id = ui.scene;
		const open = next => {
			ui.scene = next;
			ui.trial = null;
			renderPage();
			if (typeof window !== "undefined") window.scrollTo(0, 0);
		};
		if (!id) {
			const rows = Object.entries(view.scenes).map(([key, name]) => {
				const draw = key === "Draw";
				const item = draw ? imageProvider() : pickProvider(val, key + "Provider") || provider();
				const model = draw ? val("ImageModel") || item?.image?.model : val(key + "Model") || val(modelName(item)) || item.model;
				const level = val(key + "Effort") || val("ReasoningEffort");
				const effort = item?.reasoning?.options.includes(level) ? level : item?.reasoning?.default;
				const status = !Object.keys(draft).length && (view.issues[key] || (draw && view.issues.Image));
				const web = val(key + "Search") || (key === "Search" && val("DailySearch"));
				const summary = !item ? "未启用" : [item.label, model, !draw && item.reasoning && effortNames[effort], !draw && (policyNames[web] || (val("WebSearch") === "1" && !["Vision", "Compose"].includes(key) ? "允许联网" : "不联网"))].filter(Boolean).join(SEP);
				return h("button", { type: "button", class: "row pick route", onclick: () => open(key) },
					grow(label(name), h("p", { class: "hint" + (status ? " bad" : "") }, status || summary)), icon("chevron", 16));
			});
			return card({ title: "场景管理", hint: "默认使用 " + provider().label + "，同一家共用密钥。" }, list([toggleRow("自动识别场景", "AutoScenes", "scenes"), ...rows]), foot("在手机上按关键词识别，不额外调用模型。语音口令只覆盖当次，优先于快捷模式和场景设置。"));
		}
		const after = () => { ui.trial = null; renderOne("scenes"); };
		const choose = (title, field, options) => selectRow({ title, name: id + field, options, after });
		const item = pickProvider(val, id + "Provider") || provider();
		const first = { value: "", label: "跟随默认" };
		const rows = [
			selectRow({ title: "服务商", name: id + "Provider", options: providerOptions(id + "Provider", [first]), after: () => {
				for (const key of ["Model", "Effort", "Search"]) edit(id + key, "");
				after();
			} }),
			textRow({ title: "模型", name: id + "Model", placeholder: val(modelName(item)) || item.model || "必填", after: linkButton("选择", () => pickModel(id)) }),
		];
		if (item.id !== provider().id && !keyOptional(item) && !item.missing) rows.push(secretRow(item.label + " 密钥", item));
		if (item.reasoning) {
			const nativeGemini = item.id === "gemini" && (["auto", "force"].includes(val(id + "Search")) || (!val(id + "Search") && val("WebSearch") === "1"));
			const levels = item.reasoning.options.filter(v => !nativeGemini || !["off", "xhigh"].includes(v));
			rows.push(choose("思考等级", "Effort", [first, ...levels.map(value => ({ value, label: effortNames[value] + " · " + value }))]));
		}
		if (item.search) rows.push(choose("联网搜索", "Search", [first, ...optionsOf(id === "Draw" ? { off: "不联网" } : policyNames)]));
		rows.push(textRow({ title: "最长等待（秒）", name: id + "Timeout", numeric: true, placeholder: val("Timeout") || "60" }),
			textRow({ title: "回答长度上限", name: id + "MaxTokens", numeric: true, placeholder: val("MaxTokens") || "自动" }),
			choose("失败处理", "Failure", [first, { value: "stop", label: "显示错误，不兜底" }]),
			areaRow({ title: "专属提示词", value: val(id + "Prompt"), placeholder: "留空使用默认提示词", rows: 3, oninput: e => edit(id + "Prompt", e.target.value) }));
		const trial = async () => {
			if (!(await ask("测试当前场景", "向 " + item.label + " 发送一条文字测试，可能产生费用。不会发送照片或历史对话。", { confirm: "测试" }))) return;
			ui.testing = true;
			after();
			const result = await api("test", { values: draft, scene: id, prompt: id === "Search" ? "搜索今天的科技新闻，简答一句。" : "" });
			ui.testing = false;
			if (ui.scene !== id) return;
			ui.trial = result;
			renderOne("scenes");
		};
		rows.push(actionRow(button({ text: "测试当前场景", primary: true, busy: ui.testing, onclick: trial }), button({ text: "跟随默认配置", onclick: () => {
			for (const field of view.sceneFields) edit(id + field, "");
			after();
		} })));
		if (ui.trial) rows.push(resultRow({ ok: ui.trial.ok, meta: [ui.trial.model, ui.trial.effort, ui.trial.search].filter(Boolean).join(SEP), body: ui.trial.reply || ui.trial.error }));
		return card({ title: view.scenes[id], hint: id === "Draw" ? "这里配置理解画图指令的模型，出图模型在下方。" : "留空继承默认配置，改完请保存。", action: linkButton("全部场景", () => open(null)) },
			list(rows), foot("自动模式按时效关键词联网。强制联网无法核实搜索时会报错。等待时间为主备合计 10–110 秒。"));
	};
	const privacyCard = () => {
		const clear = async (target, title) => {
			if (!(await ask(title, "仅清理手机本地缓存，无法撤销。密钥、场景和用量统计保留。", { confirm: "清除", danger: true }))) return;
			const res = await api("clear-data", { target });
			if (res.ok && target === "images") ui.drawResult = null;
			toast(res.ok ? "已清除" : res.error, res.ok ? "" : "bad");
		};
		return group("会话与隐私", [toggleRow("保留追问上下文", "KeepContext", "privacy"), toggleRow("保留识图照片", "KeepPhotos", "privacy"),
			...Object.entries({ sessions: "清除全部会话及照片", photos: "仅清除识图照片", images: "清除绘图缓存" }).map(([key, name]) => row(linkButton(name, () => clear(key, name))))],
			"关闭后停止读写相应的历史记录。已有缓存可单独清除。清除统计不会删除会话。");
	};
	// ---------- 失败自动兜底 ----------

	const fallbackCard = () => {
		const open = Boolean(ui.open.fallback);
		const fb = val("FallbackProvider");
		const toggleOpen = () => {
			ui.open.fallback = !open;
			renderOne("fallback");
		};
		const fbLabel = !fb ? "未启用" : fb === "qianwen" ? "自动退回千问" : (providers(val).find(p => p.id === fb)?.label || fb);
		const head = h(
			"div",
			{
				class: "card-head click",
				role: "button",
				tabindex: "0",
				"aria-expanded": open ? "true" : "false",
				onclick: toggleOpen,
				onkeydown: event => {
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					toggleOpen();
				},
			},
			grow(h("h2", {}, "失败自动兜底"), h("p", { class: "hint" }, fb ? "主模型失败或超时后切到：" + fbLabel : "主模型失败时直接报错")),
			badge(fb ? fbLabel : "关闭", fb ? "good" : ""),
			h("span", { class: "chev" }, icon("chevron", 18)),
		);
		const fbRows = [
			selectRow({
				title: "备用服务商",
				name: "FallbackProvider",
				options: providerOptions("FallbackProvider", [
					{ value: "", label: "不启用" },
					{ value: "qianwen", label: "自动退回千问" },
				]),
				after: () => renderOne("fallback"),
			}),
		];
		if (fb && fb !== "qianwen") {
			fbRows.push(textRow({ title: "备用模型", name: "FallbackModel", placeholder: "留空用该服务商默认模型", after: linkButton("选择", () => pickModel("fallback")) }));
		}
		const body = open ? [list(fbRows), foot("主备共用时间额度。备用模型只做普通回答，切换服务商时只发送当前问题。强制联网失败时直接提示。")] : [];
		return h("section", { class: "card" + (open ? " open" : "") }, head, ...body);
	};

	// ---------- 联网搜索 ----------

	/** 联网搜索现在是不是打开（含还没保存的修改）。支持全部 5 家内置服务商 */
	const searchOn = () => Boolean(provider().search) && val("WebSearch") === "1";

	/** 联网搜索：开关 + 说明（ChatGPT / Grok / Claude / Gemini / DeepSeek 均支持） */
	const searchCard = () => {
		const info = provider().search;
		if (!info) return null;
		const on = searchOn();
		return h(
			"section",
			{ class: "card" },
			h(
				"div",
				{ class: "card-head" },
				grow(h("h2", {}, "联网搜索"), h("p", { class: "hint" }, info.note || "回答前先上网搜索")),
				switchControl(on, "联网搜索", next => {
					edit("WebSearch", next ? "1" : "0");
					renderPage();
				}),
			),
			h(
				"div",
				{ class: "explain" },
				h("p", { class: "summary" }, "允许服务商调用搜索工具。可到「场景」为具体任务选择自动或强制联网。"),
				h("p", { class: "state" + (on ? " active" : "") }, info.blocksImage ? "打开：联网搜索生效，这时 Siri 不能画图。" : "打开：联网搜索生效，可与画图同时使用。"),
				h("p", { class: "state" + (on ? "" : " active") }, "关闭：只用模型自己的知识回答（也可用语音口令「上网查…」单次开启）。"),
			),
		);
	};

	// ---------- 提示词页 ----------

	/** 三份提示词：每一类请求一份 */
	const PROMPTS = {
		SystemPrompt: { title: "Siri 对话提示词", builtin: () => (val("ImageProvider") ? view.builtin.draw : view.builtin.plain), notes: "每次提问，手机上的当前时间会自动附在最后。" },
		ComposePrompt: { title: "写作工具提示词", builtin: () => view.builtin.compose, notes: "给写作工具里的「撰写」用。\n输出格式的要求（正文加三条修改建议）会自动附在后面，不用写。\n每次请求，手机上的当前时间会自动附在最后。" },
		VisionPrompt: { title: "视觉智能提示词", builtin: () => view.builtin.vision, notes: "给相机识图用，照片会连同提示词一起交给模型。\n每次请求，手机上的当前时间会自动附在最后。" },
	};

	/** 一份提示词：折叠着只显示是「内置」还是「自定义」，点开才能看和改。选自定义时先带出内置内容，方便在它的基础上改 */
	const promptCard = name => {
		const def = PROMPTS[name];
		const builtin = def.builtin();
		const mode = ui.promptMode[name] || (val(name) ? "custom" : "builtin");
		const open = Boolean(ui.open[name]);
		const toggleOpen = () => {
			ui.open[name] = !open;
			renderOne("prompt:" + name);
		};
		const head = h(
			"div",
			{
				class: "card-head click",
				role: "button",
				tabindex: "0",
				"aria-expanded": open ? "true" : "false",
				onclick: toggleOpen,
				onkeydown: event => {
					if (event.key !== "Enter" && event.key !== " ") return;
					event.preventDefault();
					toggleOpen();
				},
			},
			grow(h("h2", {}, def.title), h("p", { class: "hint" }, mode === "custom" ? "自定义" + SEP + Array.from(val(name) || builtin).length + " 字" : "使用内置")),
			badge(mode === "custom" ? "自定义" : "内置", mode === "custom" ? "accent" : ""),
			h("span", { class: "chev" }, icon("chevron", 18)),
		);
		const body = open
			? [
					list([
						row(
							segmented(
								[
									{ value: "builtin", label: "内置" },
									{ value: "custom", label: "自定义" },
								],
								mode,
								pick => {
									ui.promptMode[name] = pick;
									if (pick === "builtin") edit(name, "");
									renderOne("prompt:" + name);
								},
							),
						),
						mode === "custom" ? areaRow({ value: val(name) || builtin, rows: 12, oninput: event => edit(name, event.target.value) }) : areaRow({ value: builtin, rows: 9, readonly: true }),
					]),
					foot((mode === "custom" ? "上面是内置提示词，可以直接在它的基础上改。\n全部删掉就等于用内置的。\n" : "这是内置提示词。想自己写，点上面的「自定义」。\n") + def.notes),
				]
			: [];
		return h("section", { class: "card" + (open ? " open" : "") }, head, ...body);
	};

	// ---------- 接管页 ----------

	const introCard = () => h("div", { class: "intro" }, h("p", {}, "这里决定哪些请求交给你的模型。"), h("p", {}, "靠请求里的 User-Agent 认出是哪个功能发的。"), h("p", {}, "关掉的那一项，原样交给千问。"), h("p", {}, "默认全部打开，改完要点「保存」。"));

	/** 一类接管：开关 + 说明（做什么、打开会怎样、关闭会怎样）+ 识别依据。当前的状态那一条会高亮 */
	const featureCard = item => {
		const on = featureOn(item);
		return h(
			"section",
			{ class: "card" },
			h(
				"div",
				{ class: "card-head" },
				chip(FEATURE_ICON[item.id], on ? "" : "muted"),
				grow(h("h2", {}, item.name), h("p", { class: "hint" }, "识别：" + item.basis)),
				switchControl(on, item.name, next => {
					edit(item.arg, next ? "1" : "0");
					renderOne("feature:" + item.id);
				}),
			),
			h("div", { class: "explain" }, h("p", { class: "summary" }, item.summary), h("p", { class: "state" + (on ? " active" : "") }, item.on), h("p", { class: "state" + (on ? "" : " active") }, item.off)),
		);
	};

	const directivesCard = () => {
		const on = val("EnableDirectives") !== "0";
		return h(
			"section",
			{ class: "card" },
			h(
				"div",
				{ class: "card-head" },
				chip("bolt", on ? "" : "muted"),
				grow(h("h2", {}, "语音口令快捷调度"), h("p", { class: "hint" }, "仅对本次 Siri 对话生效")),
				switchControl(on, "语音口令快捷调度", next => {
					edit("EnableDirectives", next ? "1" : "0");
					renderOne("directives");
				}),
			),
			h(
				"div",
				{ class: "explain" },
				h("p", { class: "summary" }, "说话开头带口令，无需打开面板即可单次切模式："),
				h("p", { class: "state" + (on ? " active" : "") }, "由低到高可说「快速回答」「仔细想想」「深度思考」「极限思考」「最高等级思考」。可搭配「上网查」「不要联网」「用 GPT」「用主模型」。说「原版千问」可放行本次。"),
				h("p", { class: "state" + (on ? "" : " active") }, "关闭：所有语音原样发给当前配置的模型，不做口令识别。"),
			),
		);
	};

	// ---------- 设置页 ----------

	const copyEntryUrl = async () => {
		const url = view.defaults?.entryUrl || "https://oauth2-open.qianwen.com/gateway/oauth/banned";
		try {
			if (navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(url);
				return toast("已复制面板直达网址", "good");
			}
		} catch {}
		toast("请长按上方地址复制：" + url);
	};

	const shortcutCard = () => {
		const url = view.defaults?.entryUrl || "https://oauth2-open.qianwen.com/gateway/oauth/banned";
		return card(
			{ title: "快捷入口" },
			list([staticRow("直达网址", url), actionRow(button({ text: "复制直达网址", primary: true, onclick: copyEntryUrl }))]),
			foot("一步直达技巧：\n1) 在 Safari 点底部分享 →「添加到主屏幕」，令牌过期时点「重新打开设置面板」即可一键刷新；\n2) 或在 iOS「快捷指令」里新建一条「打开 URL」，粘贴上方网址并添加到桌面或控制中心。"),
		);
	};

	const generalCard = () => {
		const levels = [
			["OFF", "关闭"],
			["ERROR", "只记错误"],
			["WARN", "警告（默认）"],
			["INFO", "信息"],
			["DEBUG", "调试"],
			["ALL", "全部"],
		].map(([value, text]) => ({ value, label: text }));
		const showTag = val("ShowModelTag") === "1";
		const rows = [
			row(
				grow(label("回答末尾显示模型署名")),
				switchControl(showTag, "回答末尾显示模型署名", next => {
					edit("ShowModelTag", next ? "1" : "0");
					renderOne("general");
				}),
			),
			showTag && selectRow({ title: "署名样式", name: "TagStyle", options: optionsOf({ simple: "简洁", standard: "标准", detail: "详细" }), after: () => renderOne("general") }),
			textRow({ title: "最多等待（秒）", name: "Timeout", placeholder: String(view.limits.timeout.default), numeric: true }),
			textRow({ title: "回答长度上限", name: "MaxTokens", placeholder: "不限制", numeric: true }),
			textRow({ title: "请求策略", name: "Policy", placeholder: "自动" }),
			textRow({ title: "账号名", name: "AccountText", placeholder: "{model} · {balance}" }),
			selectRow({ title: "日志等级", name: "LogLevel", options: levels, fallback: "WARN", after: () => {} }),
		];
		return group(
			"通用",
			rows,
			"模型署名：开启后在 Siri 对话与识图回答末尾附一行「— 服务商 · 模型名」（如 — ChatGPT · gpt-6.3-astra），不影响写作工具正文，也不会写入追问上下文。\n最多等待：要等模型写完才会显示，范围 " + view.limits.timeout.min + " 到 " + view.limits.timeout.max + "。\n请求策略：连不上时，填你的代理策略组名称。\n账号名：显示在 iOS 设置里千问的账号处。可以用 {provider} 服务商、{model} 模型名、{balance} 余额，用「 · 」隔开；某一段是空的就不显示。",
		);
	};

	const maintenanceCard = () => {
		const count = view.saved.filter(name => !name.startsWith("Custom")).length;
		const customs = idsOf(saved).length;
		return card(
			{ title: "维护" },
			list([actionRow(button({ text: "清除统计", onclick: clearStats }), button({ text: "恢复为" + source.name, danger: true, onclick: resetAll }))]),
			foot([count ? "面板里保存了 " + count + " 项设置，它们优先于" + source.name + "。" : "还没有在面板里保存过设置，现在用的都是" + source.name + "。", customs ? "另有 " + customs + " 个自定义服务商，恢复时会保留。" : ""].filter(Boolean).join("\n")),
		);
	};

	const aboutCard = () => card({ title: "关于" }, list([staticRow("版本", view.version || "开发版"), staticRow("运行位置", "你的手机（" + tool + " 本地）")]), foot("接管的请求在手机本地处理，不会发给千问。\n只有你选的模型服务商会收到问题。"));

	// ---------- 外观 ----------

	// 没有 siriGlass（旧页面、测试）就不显示「外观」
	const glassApi = () => (typeof siriGlass === "undefined" ? null : siriGlass);

	const lookCard = () => {
		const api = glassApi();
		if (!api) return null;
		const minimal = api.look().theme === "minimal";
		const themeRow = row(
			label("主题"),
			segmented(
				[
					{ value: "glass", label: "高斯模糊" },
					{ value: "minimal", label: "简约" },
				],
				minimal ? "minimal" : "glass",
				pick => {
					api.set({ theme: pick });
					renderOne("look");
				},
			),
		);
		return card(
			{ title: "外观" },
			list([themeRow]),
			foot(minimal ? "简约主题使用纯色分组卡片并关闭背景动效，更省电。\n保存在当前浏览器，浅色与深色跟随系统。" : "高斯模糊主题使用半透明磨砂卡片与柔光动态背景。\n保存在当前浏览器，浅色与深色跟随系统。"),
		);
	};

	// ---------- 应用壳：页面、头部、导航 ----------

	/** 页面 → 里面的卡片（id 就是 renderOne 用的名字） */
	const PAGES = [
		{ id: "overview", label: "概览", glyph: "home", cards: ["hero", "mode", "stats", "usage", "takeover", "history"] },
		{ id: "models", label: "模型", glyph: "cpu", cards: ["model", "search", "test", "image", "routing", "fallback"] },
		{ id: "scenes", label: "场景", glyph: "scenes", cards: ["scenes", "drawScene"] },
		{ id: "prompts", label: "提示词", glyph: "text", cards: ["prompt:SystemPrompt", "prompt:ComposePrompt", "prompt:VisionPrompt"] },
		{ id: "features", label: "接管", glyph: "toggle", cards: ["intro", "directives", "feature:vision", "feature:compose", "feature:chat", "feature:account"] },
		{ id: "settings", label: "设置", glyph: "sliders", cards: ["look", "shortcut", "general", "privacy", "maintenance", "about"] },
	];

	const BUILDERS = {
		hero: heroCard,
		mode: modeCard, usage: sceneStats, scenes: sceneCard, privacy: privacyCard,
		drawScene: () => ui.scene === "Draw" ? imageCard() : null,
		stats: statsCard,
		takeover: takeoverCard,
		history: historyCard,
		model: modelCard,
		search: searchCard,
		test: testCard,
		image: imageCard,
		routing: routingCard,
		fallback: fallbackCard,
		intro: introCard,
		directives: directivesCard,
		look: lookCard,
		shortcut: shortcutCard,
		general: generalCard,
		maintenance: maintenanceCard,
		about: aboutCard,
	};

	/** 按 id 生成一张卡片 */
	const build = id => {
		if (id.startsWith("prompt:")) return promptCard(id.slice(7));
		if (id.startsWith("feature:")) return featureCard(view.features.find(item => item.id === id.slice(8)));
		return BUILDERS[id]();
	};

	const logo = () => (brandIcons ? picture(brandIcons, "logo") : h("span", { class: "logo" }, icon("bolt", 20)));

	/** 右上角的状态：没配好 / 接管项有关着的 / 运行中 */
	const statusPill = () => {
		if (view.native) return { text: "原生千问", tone: "warn" };
		if (!view.config.ok || Object.keys(view.issues).length) return { text: "未配置", tone: "bad" };
		const off = view.features.filter(item => !item.enabled).length;
		if (off === 0) return { text: "运行中", tone: "good" };
		return { text: off === view.features.length ? "已全部关闭" : "部分已关闭", tone: "warn" };
	};

	const headerKids = () => {
		const pill = statusPill();
		const page = PAGES.find(item => item.id === ui.page);
		return [
			h("div", { class: "brand" }, logo(), h("div", { class: "brand-text" }, h("p", { class: "app-name" }, "Siri 大模型"), h("p", { class: "sub" }, view.config.label ? view.config.label + SEP + view.config.model : "还没选好服务商"))),
			h("h1", { class: "page-title" }, page.label),
			h("span", { class: "pill " + pill.tone }, pill.text),
		];
	};

	const navKids = () => [
		h("div", { class: "side-brand" }, logo(), h("span", {}, "Siri 大模型")),
		...PAGES.map(item => h("button", { type: "button", class: "tab", "aria-current": item.id === ui.page ? "page" : null, onclick: () => go(item.id) }, h("span", { class: "ico" }, icon(item.glyph, 22)), h("span", { class: "tab-label" }, item.label))),
	];

	/** 应用壳的三个部分，和当前页面里每张卡片的容器 */
	const chrome = {};
	const slots = new Map();

	/** 重画整个应用壳和当前页面（保存、恢复这类会改变设置的操作之后用） */
	function renderAll() {
		chrome.header = h("header", { class: "appbar" });
		chrome.nav = h("nav", { class: "tabs", "aria-label": "页面" });
		chrome.page = h("div", { class: "page" });
		app.replaceChildren(h("div", { class: "shell" }, chrome.nav, h("main", { class: "main" }, chrome.header, chrome.page)));
		renderChrome();
		renderPage();
	}

	function renderChrome() {
		chrome.header.replaceChildren(...headerKids());
		chrome.nav.replaceChildren(...navKids());
	}

	/** 重画当前页面里的全部卡片（服务商这类会改变页面结构的选项变化时用） */
	function renderPage() {
		slots.clear();
		chrome.page.replaceChildren(
			...PAGES.find(item => item.id === ui.page).cards.flatMap(id => {
				const node = build(id);
				if (!node) return [];
				const slot = h("div", { class: "slot" }, node);
				slots.set(id, slot);
				return [slot];
			}),
		);
	}

	/** 只重画一张卡片（不打断别处正在输入的内容）；这张卡片不在当前页面、或者页面已经过期时什么也不做 */
	function renderOne(id) {
		if (id === "image" && ui.page === "scenes") id = "drawScene";
		if (view) slots.get(id)?.replaceChildren(build(id));
	}

	/** 换到另一个页面。草稿不受影响 */
	function go(id) {
		ui.page = id;
		ui.scene = null;
		ui.trial = null;
		renderChrome();
		renderPage();
		if (typeof window !== "undefined") window.scrollTo(0, 0);
	}

	// ---------- 保存栏、提示、过期 ----------

	const countEl = h("span", { class: "count" });
	const saveButton = h("button", { type: "button", class: "btn primary small", onclick: () => save() }, "保存");
	const bar = h("div", { class: "savebar", role: "region", "aria-label": "未保存的修改" }, countEl, h("button", { type: "button", class: "btn small", onclick: () => discard() }, "放弃"), saveButton);
	const toastEl = h("div", { class: "toast", role: "status" });
	layer.append(bar, toastEl);

	function syncBar() {
		const count = Object.keys(draft).length;
		bar.classList.toggle("show", count > 0 && view !== null);
		countEl.textContent = count + " 项未保存";
		saveButton.disabled = saving;
	}

	function toast(message, tone) {
		toastEl.textContent = message;
		toastEl.className = "toast show " + (tone || "");
		clearTimeout(toastTimer);
		toastTimer = setTimeout(
			() => {
				toastEl.className = "toast";
			},
			tone === "bad" ? 6000 : 2200,
		);
	}

	/** 没有设置数据可以显示时（载入中、过期、连不上）整个页面换成一张说明 */
	function notice(title, message) {
		app.replaceChildren(h("main", { class: "notice" }, logo(), h("h1", {}, title), h("p", {}, message)));
	}

	function expire() {
		view = null;
		clearTimeout(ui.timer);
		closeSheet();
		syncBar();
		notice("链接已过期", "回到 iOS 设置，点千问的「反馈与申诉」。\n会重新打开设置面板。");
	}

	async function save() {
		saving = true;
		syncBar();
		const sent = { ...draft };
		const result = await api("save", { set: sent });
		saving = false;
		if (!result.ok) {
			syncBar();
			return toast(result.error, "bad");
		}
		view = result;
		for (const [key, value] of Object.entries(sent)) if (draft[key] === value) delete draft[key];
		ui.promptMode = {};
		ui.trial = null;
		renderAll();
		syncBar();
		toast(Object.keys(view.issues).length ? "已保存，概览中有待补配置" : "已保存");
		refreshBalance();
	}

	function discard() {
		ui.trial = null;
		draft = {};
		ui.promptMode = {};
		renderPage();
		syncBar();
	}

	// ---------- 操作 ----------

	/** 把接口返回的运行信息放进 view，并重画受影响的卡片（不动设置项，不打断正在输入的内容） */
	function applyRuntime(result) {
		Object.assign(view, { native: result.native, status: result.status, config: result.config, stats: result.stats, sceneStats: result.sceneStats, history: result.history });
		for (const id of ["hero", "mode", "stats", "takeover", "history"]) renderOne(id);
		chrome.header.replaceChildren(...headerKids());
	}

	async function reloadStatus() {
		const result = await api("state");
		if (result.ok && view) applyRuntime(result);
	}

	async function refreshBalance() {
		if (!view || view.native || !view.status.balanceSupported) return;
		ui.balanceBusy = true;
		renderOne("hero");
		const result = await api("balance");
		ui.balanceBusy = false;
		if (result.ok && view) {
			view.status.balance = result.balance;
			if (result.accountName) view.status.accountName = result.accountName;
		}
		if (view) {
			renderOne("hero");
			renderOne("stats");
		}
	}

	async function runTest() {
		ui.testBusy = true;
		ui.testResult = null;
		renderOne("hero");
		renderOne("test");
		ui.testResult = await api("test", { values: draft, prompt: ui.testText });
		ui.testBusy = false;
		renderOne("hero");
		renderOne("test");
		reloadStatus();
	}

	async function runDraw() {
		ui.drawBusy = true;
		ui.drawResult = null;
		renderOne("image");
		ui.drawResult = await api("draw", { values: draft, prompt: ui.drawText });
		ui.drawBusy = false;
		renderOne("image");
	}

	async function clearStats() {
		if (!(await ask("清除统计", "清除累计次数、请求记录、最近一次请求和测试结果？", { confirm: "清除" }))) return;
		const result = await api("clear-stats");
		if (!result.ok) return toast(result.error, "bad");
		ui.testResult = null;
		applyRuntime(result);
		renderPage();
		toast("已清除");
	}

	async function resetAll() {
		if (!(await ask("恢复为" + source.name, "清掉面板里保存的设置，" + source.reset + "？\n自定义服务商会保留。", { confirm: "恢复", danger: true }))) return;
		const result = await api("reset");
		if (!result.ok) return toast(result.error, "bad");
		view = result;
		draft = {};
		ui.promptMode = {};
		renderAll();
		syncBar();
		toast("已恢复");
	}

	// ---------- 弹层：选择模型、添加服务商 ----------

	function closeSheet() {
		ui.sheet = null;
		layer.querySelector(".sheet-mask")?.remove();
	}

	/** 从底部弹出一层（点遮罩或「取消」收起），返回放内容的容器 */
	function openSheet(title) {
		const body = h("div", { class: "sheet-body" });
		const mask = h(
			"div",
			{
				class: "mask bottom sheet-mask",
				onclick: event => {
					if (event.target === mask) closeSheet();
				},
			},
			h("div", { class: "sheet", role: "dialog", "aria-label": title }, h("div", { class: "sheet-head" }, h("strong", {}, title), linkButton("取消", closeSheet)), body),
		);
		layer.querySelector(".sheet-mask")?.remove();
		layer.append(mask);
		return body;
	}

	/**
	 * 向服务商取模型列表，弹出来让用户点选。
	 * 选对话模型时，名字看起来不是对话的（嵌入、语音、画图……）默认藏起来，列表最后有一行可以展开。
	 */
	async function pickModel(target) {
		const fieldMap = { image: "ImageModel", fallback: "FallbackModel" };
		const cardMap = { image: "image", fallback: "fallback" };
		const scene = Object.hasOwn(view.scenes, target);
		const name = scene ? target + "Model" : fieldMap[target] || modelName(provider());
		const sheet = { target, query: "", models: [], hidden: [], showAll: false };
		ui.sheet = sheet;
		const items = h("div", { class: "list boxed" });
		const search = h("input", {
			type: "search",
			class: "search",
			placeholder: "搜索",
			autocomplete: "off",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: "false",
			oninput: () => {
				sheet.query = search.value;
				fill();
			},
		});
		const body = openSheet("选择模型");
		body.append(wait("正在向服务商获取模型列表……"));

		function fill() {
			const query = sheet.query.trim().toLowerCase();
			const pool = sheet.showAll ? [...sheet.models, ...sheet.hidden].sort() : sheet.models;
			const shown = pool.filter(id => id.toLowerCase().includes(query));
			const rows = shown.length
				? shown.slice(0, 200).map(id =>
						h(
							"button",
							{
								type: "button",
								class: "row pick",
								onclick: () => {
									edit(name, id);
									closeSheet();
									renderOne(scene ? "scenes" : cardMap[target] || "model");
								},
							},
							id,
						),
					)
				: [h("div", { class: "row wait" }, pool.length || sheet.hidden.length ? "没有匹配的模型" : "服务商没有返回任何模型")];
			if (sheet.hidden.length && !sheet.showAll) {
				rows.push(
					h(
						"button",
						{
							type: "button",
							class: "row link-row",
							onclick: () => {
								sheet.showAll = true;
								fill();
							},
						},
						"显示另外 " + sheet.hidden.length + " 个（嵌入、语音、画图等）",
					),
				);
			}
			items.replaceChildren(...rows);
		}

		const result = await api("models", { values: draft, target });
		if (ui.sheet !== sheet) return;
		if (!result.ok) {
			body.replaceChildren(h("p", { class: "sheet-note bad" }, result.error));
			return;
		}
		sheet.models = result.models;
		sheet.hidden = result.hidden || [];
		body.replaceChildren(search, items);
		fill();
	}

	/** 添加服务商：弹出模板列表，点一个就照它新建一份自定义服务商（还只是草稿，点「保存」才写入） */
	function openTemplates() {
		ui.sheet = { target: "templates" };
		const body = openSheet("添加服务商");
		for (const group of ["通用", "常用服务", "本机"]) {
			body.append(
				h("p", { class: "group-title" }, group),
				h(
					"div",
					{ class: "list boxed" },
					view.templates
						.filter(item => item.group === group)
						.map(item =>
							h(
								"button",
								{ type: "button", class: "row tpl", onclick: () => addCustom(item) },
								grow(h("p", { class: "l1" }, item.name), h("p", { class: "l2" }, [item.name === formatInfo(item.format).label ? "" : formatInfo(item.format).label, item.note || item.url.replace(/^https?:\/\//, "")].filter(Boolean).join(SEP))),
								h("span", { class: "chev" }, icon("chevron", 16)),
							),
						),
				),
			);
		}
	}

	/** 照模板新建一份自定义服务商，并选用它；名字和已有的重复时加个序号 */
	function addCustom(template) {
		const ids = idsOf(val);
		closeSheet();
		if (ids.length >= view.limits.custom) return toast("最多添加 " + view.limits.custom + " 个自定义服务商。", "bad");
		let id = "";
		while (!id || ids.includes(id) || idsOf(saved).includes(id)) id = (Math.random().toString(36).slice(2) + "000000").slice(0, 6);
		const names = ids.map(other => val(fieldName(other, "Name")));
		let name = template.name;
		for (let number = 2; names.includes(name); number++) name = template.name + " " + number;
		edit("CustomIds", [...ids, id].join(","));
		edit(fieldName(id, "Name"), name);
		edit(fieldName(id, "Format"), template.format);
		if (template.url) edit(fieldName(id, "URL"), template.url);
		edit("Provider", "custom:" + id);
		renderPage();
	}

	/** 删除一份自定义服务商：先问一句；只是改草稿（把它从编号清单里去掉），点「保存」才真的删（它的设置、密钥由保存时一起清掉） */
	async function deleteCustom(id) {
		const name = customItem(id, val).label;
		if (!(await ask("删除服务商", "把「" + name + "」从列表里去掉？\n点「保存」后才真的删除，点「放弃」可以恢复。", { confirm: "删除", danger: true }))) return;
		for (const field of view.customFields) delete draft[fieldName(id, field)];
		edit("CustomIds", idsOf(val).filter(other => other !== id).join(","));
		if (val("Provider") === "custom:" + id) edit("Provider", view.providers[0].id);
		for (const key of [...Object.keys(view.scenes), "Image", "Fallback"]) {
			if (val(key + "Provider") !== "custom:" + id) continue;
			for (const field of view.scenes[key] ? view.sceneFields : ["Provider", "Model"]) edit(key + field, "");
		}
		renderPage();
	}

	// ---------- 启动 ----------

	notice("正在载入", "稍等一下……");
	(async () => {
		const result = await api("state");
		if (!result.ok) {
			// 过期的提示已经由 api 画好了，只有还停在「载入中」才换成失败的原因
			if (view === null && app.querySelector("h1")?.textContent === "正在载入") notice("打不开", result.error || "加载失败。");
			return;
		}
		view = result;
		renderAll();
		syncBar();
		refreshBalance();
	})();
}
