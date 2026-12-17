/**
 * 本地持久化存储键名隔离。
 * 打包发布时由 build.mjs 注入每个用户独立的随机前缀（__SIRI_LLM_STORAGE_NS__），
 * 防止同一代理工具中其他第三方脚本通过猜测固定键名（如 SiriLLMSettings）读取密钥或对话记录。
 * 源码直跑测试时前缀为空，保持键名与单元测试一致。
 */
export const STORAGE_NS = typeof __SIRI_LLM_STORAGE_NS__ === "string" ? __SIRI_LLM_STORAGE_NS__ : "";

/**
 * 生成带命名空间前缀的存储键名。
 * @param {string} key 原始键名
 * @returns {string} 实际读写使用的键名
 */
export const storageKey = key => (STORAGE_NS ? `${STORAGE_NS}_${key}` : key);
