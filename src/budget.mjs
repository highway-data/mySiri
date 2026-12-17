/**
 * 还剩多少秒。一次问话里可能要依次做好几件事（问模型 → 画图），它们共用「最多等多少秒」这一个额度。
 * @param {number} started 开始时间（毫秒时间戳）
 * @param {number} timeout 总共允许的秒数
 * @param {number} [now] 当前时间（毫秒时间戳），测试时可以传入
 * @returns {number} 剩余的整数秒，时间用完后是 0 或负数
 */
export const secondsLeft = (started, timeout, now = Date.now()) => Math.floor((started + timeout * 1000 - now) / 1000);

// 120 秒脚本上限中最多使用 110 秒。场景等待时间是主备共用上限。
export function splitBudget(total, hasBackup) {
	const seconds = Math.min(110, total);
	const reserve = hasBackup ? Math.min(35, Math.max(5, Math.round(seconds / 3))) : 0;
	return { primary: seconds - reserve, total: seconds };
}
