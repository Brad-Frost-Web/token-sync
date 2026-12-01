// A named preset travels through token-sync/1 as a single scoped property.
export const PRESET_KEY = '--token-sync-eddie-theme';

export function presetLayer(catalog) {
  return {
    key: PRESET_KEY,
    recognizes: (value) => Object.hasOwn(catalog, value),
    covers: (key) => key.startsWith('--ed-') || key.startsWith('contract:'),
  };
}
