import { UTM_KEYS } from '../query/attribution';

export const CAMPAIGN_EVENT_TYPES: string[] = ['page_view', 'screen_view'];

export function isCampaignValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= 200;
}

export function campaignAttribution(
  eventType: string,
  properties: Record<string, unknown>,
): Record<string, string> {
  const attribution: Record<string, string> = {};
  if (CAMPAIGN_EVENT_TYPES.includes(eventType)) {
    for (const key of UTM_KEYS) {
      const value = properties[key];
      if (isCampaignValue(value)) {
        attribution[key] = value;
      }
    }
  }
  return attribution;
}
