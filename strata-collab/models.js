// 两个本地主模型的实际 DSH 模型 ID。
// 只按这两个（或配置中显式列出的）ID 精确匹配，不能按厂商、provider 名或模糊名称推断，
// 否则 DeepSeek、其他本地模型或未来新增模型会被误判为协同对象。
export const LOCAL_MODELS = Object.freeze({
  'qwen4-35b-a3b-ud-iq4_xs': Object.freeze({ id: 'qwen4-35b-a3b-ud-iq4_xs', label: 'UD-IQ4_XS' }),
  'qwen4-35b-a3b-ud-iq3_xxs': Object.freeze({ id: 'qwen4-35b-a3b-ud-iq3_xxs', label: 'UD-IQ3_XXS' }),
});

export const DEFAULT_TARGET_MODELS = Object.freeze(Object.keys(LOCAL_MODELS));

export function normalizeModelId(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** 当前模型 ID 是否属于启用协同的本地模型白名单。 */
export function isLocalModelId(value, targets = DEFAULT_TARGET_MODELS) {
  const id = normalizeModelId(value);
  if (!id) return false;
  const allow = targets instanceof Set ? targets : new Set(targets);
  if (!allow.has(id)) return false;
  return allow.has(id);
}

/** 界面与报告使用的中文友好的短标签；未知模型只显示自己的 ID。 */
export function localModelLabel(value) {
  const id = normalizeModelId(value);
  return LOCAL_MODELS[id]?.label ?? id ?? '';
}
