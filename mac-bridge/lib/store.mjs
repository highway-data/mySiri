import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/**
 * 文件版的 $persistentStore：和代理工具一样按「键 → 字符串」保存，单个值超过上限时写入失败。
 * 每次写入都原子落盘（先写 .tmp 再 rename），文件权限 0600，只有当前用户能读。
 * @param {string} file 存储文件路径
 * @param {{valueLimit?:number}} [options]
 */
export function createFileStore(file, { valueLimit = 4_000_000 } = {}) {
	let data = {};
	if (existsSync(file)) {
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
		} catch {
			// 文件损坏时从空开始，不让桥接起不来
			data = {};
		}
	}
	const flush = () => {
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
		renameSync(tmp, file);
		chmodSync(file, 0o600);
	};
	return {
		read: key => (Object.hasOwn(data, key) ? data[key] : null),
		write: (value, key) => {
			if (value === null || value === undefined) delete data[key];
			else {
				const text = String(value);
				if (text.length > valueLimit) return false;
				data[key] = text;
			}
			try {
				flush();
				return true;
			} catch {
				return false;
			}
		},
		keys: () => Object.keys(data),
	};
}
