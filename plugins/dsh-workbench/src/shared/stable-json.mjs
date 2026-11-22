export function stableJson(value) {
  if (Array.isArray(value)) return value.map(stableJson);
  if (!value || typeof value !== 'object') return value;
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const item = stableJson(value[key]);
    if (Object.hasOwn(Object.prototype, key)) {
      // Treat inherited names such as __proto__ as ordinary own data properties.
      Object.defineProperty(sorted, key, { value: item, enumerable: true, writable: true, configurable: true });
    } else {
      sorted[key] = item;
    }
  }
  return sorted;
}

export function stableJsonString(value) {
  return JSON.stringify(stableJson(value));
}
