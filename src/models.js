const DEFAULT_MODELS = [
  { id: "auto", name: "Auto", context: 168000 },
  { id: "hy3", name: "Hy3", context: 192000 },
  { id: "hy3-x", name: "Hy3-X", context: 192000 }
];

/** The provider that serves a model: the catalogue's tag, else the upstream's own. */
export function providerOf(model) {
  return String(model?.provider || model?.owned_by || "workbuddy");
}

/**
 * A model's name as a person reads it: the upstream's own name plus the
 * provider that serves it — `DeepSeek-V4.1-Flash·workbuddy`.
 *
 * Two providers publish the same model (GLM-5.3, MiniMax and Kimi are on both
 * WorkBuddy and Trae), so a list of plain names offers two identical rows and
 * no way to tell which account a request would be charged to. The id keeps
 * its `trae:` namespace for routing; only the name carries the suffix, and a
 * name that already ends in its provider's suffix is left alone so a second
 * pass cannot double it.
 */
export function modelLabel(model) {
  const provider = providerOf(model);
  const name = String(model?.name || model?.id || "").trim();
  if (!name) return provider;
  return name.endsWith(`·${provider}`) ? name : `${name}·${provider}`;
}

export function fallbackModels() {
  return DEFAULT_MODELS.map((model) => ({
    ...model,
    name: modelLabel({ ...model, owned_by: "workbuddy" }),
    object: "model",
    owned_by: "workbuddy"
  }));
}

export function modelList(models = fallbackModels()) {
  return {
    object: "list",
    data: models.map((model) => {
      const efforts = Array.isArray(model.efforts) ? model.efforts : [];
      return {
        ...model,
        id: model.id,
        object: "model",
        owned_by: model.owned_by || "workbuddy",
        display_name: modelLabel(model),
        ...(efforts.length ? {
          reasoning: true,
          supported_reasoning_levels: efforts.map((effort) => ({ effort })),
          reasoning_levels: efforts
        } : {})
      };
    })
  };
}
