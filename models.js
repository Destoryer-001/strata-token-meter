// The two local model identifiers exposed by the Strata provider.
// Keep this list exact: other providers and future API models are not local targets.
export const LOCAL_MODELS = Object.freeze({
  'qwen4-35b-a3b-ud-iq4_xs': Object.freeze({ id: 'qwen4-35b-a3b-ud-iq4_xs', label: 'UD-IQ4_XS' }),
  'qwen4-35b-a3b-ud-iq3_xxs': Object.freeze({ id: 'qwen4-35b-a3b-ud-iq3_xxs', label: 'UD-IQ3_XXS' }),
});

export function normalizeModelId(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function localModelId(value) {
  const id = normalizeModelId(value);
  return Object.prototype.hasOwnProperty.call(LOCAL_MODELS, id) ? id : null;
}
