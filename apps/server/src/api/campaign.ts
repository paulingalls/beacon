import { UTM_KEYS } from '../query/attribution';

export function campaignAttribution(
  eventType: string,
  properties: Record<string, unknown>,
): Record<string, string> {
  const attribution: Record<string, string> = {};
  if (eventType === 'page_view' || eventType === 'screen_view') {
    for (const key of UTM_KEYS) {
      const value = properties[key];
      if (typeof value === 'string' && value.trim() !== '' && value.length <= 200) {
        attribution[key] = value;
      }
    }
  }
  return attribution;
}
