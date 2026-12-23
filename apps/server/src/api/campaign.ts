import { UTM_KEYS } from '../query/attribution';

export const CAMPAIGN_EVENT_TYPES: string[] = ['page_view', 'screen_view'];

export function campaignAttribution(
  eventType: string,
  properties: Record<string, unknown>,
): Record<string, string> {
  const attribution: Record<string, string> = {};
  if (CAMPAIGN_EVENT_TYPES.includes(eventType)) {
    for (const key of UTM_KEYS) {
      const value = properties[key];
      if (typeof value === 'string' && value.trim() !== '' && value.length <= 200) {
        attribution[key] = value;
      }
    }
  }
  return attribution;
}
