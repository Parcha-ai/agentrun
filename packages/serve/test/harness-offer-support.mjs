import assert from "node:assert/strict";

/** Check the picker contract before comparing the rest of an offer. The catalog varies by host and provider. */
export function checkedOffer({ effort_levels, model_effort_levels, label, promises, ...offer }) {
  const models = new Set(offer.models);
  if (offer.default_model) {
    models.add(offer.default_model);
    assert.deepEqual(model_effort_levels[offer.default_model], effort_levels, `${offer.id}: the default and its named model agree`);
  }
  assert.deepEqual(new Set(Object.keys(model_effort_levels)), models, `${offer.id}: one entry for each exact model id`);
  const order = ["low", "medium", "high", "xhigh", "max"];
  for (const levels of [effort_levels, ...Object.values(model_effort_levels)]) {
    assert.deepEqual(levels, order.filter((level) => levels.includes(level)), `${offer.id}: distinct native levels in picker order`);
  }
  return offer;
}

/** A run's offer, without the host's concurrency or model lists. */
export function runOffer(capability) {
  const { max_concurrent_runs, models, ready_models, free_models, ...offer } = checkedOffer(capability);
  return offer;
}
