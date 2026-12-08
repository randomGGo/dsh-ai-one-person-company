export const COLD_SCHEMA_EFFECTS = Object.freeze({
  'ceo-storage-additive': { reportPrefix: 'ceoStorage', tables: 3 },
  'operations-storage-additive': { reportPrefix: 'operationsStorage', tables: 17 },
});

export function coldSchemaEffect(effect) {
  return Object.hasOwn(COLD_SCHEMA_EFFECTS, effect) ? COLD_SCHEMA_EFFECTS[effect] : null;
}
