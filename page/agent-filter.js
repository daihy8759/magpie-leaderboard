(function () {
  'use strict';

  const HIDDEN = new Set([
    'RecursiveSI/flint',
    'thinkingmachines/Inkling-2-Mini',
    'ricursiveAI/Ripple-65B-Preview',
  ]);

  function models(data) {
    const all = Array.isArray(data?.models) ? data.models : [];
    const visible = all.filter((model) => !HIDDEN.has(model.id));
    return visible.length ? visible : all;
  }

  function rows(data) {
    const ids = new Set(models(data).map((model) => model.id));
    return (Array.isArray(data?.rows) ? data.rows : []).filter((row) => ids.has(row.model));
  }

  window.LB_AGENT_FILTER = {
    hidden: [...HIDDEN],
    models,
    rows,
  };
})();
