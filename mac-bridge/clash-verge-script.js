// Siri 大模型 · Clash Verge (Rev) 全局扩展脚本
// 用法：Clash Verge → 订阅 → 「全局扩展脚本」(Script) → 编辑 → 整段粘贴替换 → 保存。
// 作用：只把三个千问主机交给本机桥接（127.0.0.1:18443），其他流量和你的机场规则完全不变；
//      订阅更新后自动重新叠加，不用重配。想临时切回原版千问：把桥接停掉或删掉这段脚本即可。
// 前提：Clash Verge 打开「虚拟网卡模式 (TUN)」，否则 Siri 等系统进程的流量抓不到。

const SIRI_BRIDGE_PORT = 18443; // 要和桥接的 SIRI_BRIDGE_PORT 一致
const SIRI_HOSTS = ["prod-yabuli.qianwen.com", "oauth2-open.qianwen.com", "yabuli-sh-prod.oss-cn-shanghai.aliyuncs.com"];
const BRIDGE_NAME = "SiriLLM-Mac-Bridge";

function main(config) {
	config.proxies = (config.proxies || []).filter(proxy => proxy && proxy.name !== BRIDGE_NAME);
	config.proxies.push({ name: BRIDGE_NAME, type: "http", server: "127.0.0.1", port: SIRI_BRIDGE_PORT, udp: false });

	const rules = [
		// 防回环：桥接（node 进程）自己把请求放行给真千问时直连，不再绕回桥接
		...SIRI_HOSTS.map(host => `AND,((PROCESS-NAME,node),(DOMAIN,${host})),DIRECT`),
		// Siri / 写作工具 / 浏览器里的设置面板 → 本机桥接
		...SIRI_HOSTS.map(host => `DOMAIN,${host},${BRIDGE_NAME}`),
	];
	const existing = (config.rules || []).filter(rule => !String(rule).includes(BRIDGE_NAME) && !SIRI_HOSTS.some(host => String(rule).includes(`(DOMAIN,${host})`)));
	config.rules = [...rules, ...existing];

	// 这三个主机如果在 fake-ip 过滤名单里，TUN 下按域名的规则可能命中不了，所以从名单里移除（只动这三项）
	if (config.dns && Array.isArray(config.dns["fake-ip-filter"])) {
		config.dns["fake-ip-filter"] = config.dns["fake-ip-filter"].filter(item => !SIRI_HOSTS.includes(item) && item !== "+.qianwen.com");
	}
	return config;
}
