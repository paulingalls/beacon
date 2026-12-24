import { KNOWN_PARAMS } from '@pi-innovations/beacon-sdk';
import { isCampaignValue } from '../api/campaign';
import { UTM_KEYS } from '../query/attribution';

function tags(url: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of new URL(url).searchParams) {
    if (
      (KNOWN_PARAMS as readonly string[]).includes(key) &&
      isCampaignValue(value) &&
      !Object.hasOwn(result, key)
    ) {
      result[key] = value;
    }
  }
  return result;
}

export class ShortLinkCampaignConflictError extends Error {}

export function validateCampaign(destination: string, campaign: Record<string, unknown>): void {
  const own = tags(destination);
  for (const key of UTM_KEYS) {
    if (own[key] !== undefined && isCampaignValue(campaign[key]) && campaign[key] !== own[key]) {
      throw new ShortLinkCampaignConflictError(`campaign conflicts with destination ${key}`);
    }
  }
}

export function resolveDestination(
  destination: string,
  campaign: Record<string, unknown>,
  request: string,
) {
  const own = tags(destination);
  const incoming = tags(request);
  const resolved = { ...own };
  for (const source of [campaign, incoming]) {
    for (const key of KNOWN_PARAMS) {
      const value = source[key];
      if (resolved[key] === undefined && isCampaignValue(value)) resolved[key] = value;
    }
  }
  let requestedCampaign: string | undefined;
  if (incoming.utm_campaign && incoming.utm_campaign !== resolved.utm_campaign) {
    if (resolved.utm_content === undefined) resolved.utm_content = incoming.utm_campaign;
    else requestedCampaign = incoming.utm_campaign;
  }
  const pairs = Object.entries(resolved)
    .filter(([key]) => own[key] === undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  let location = destination;
  if (pairs.length) {
    const hash = destination.indexOf('#');
    const head = hash < 0 ? destination : destination.slice(0, hash);
    const tail = hash < 0 ? '' : destination.slice(hash);
    const separator =
      head.endsWith('?') || head.endsWith('&') ? '' : head.includes('?') ? '&' : '?';
    location = head + separator + pairs.join('&') + tail;
  }
  const custom = Object.fromEntries(
    Object.entries(campaign).filter(([key]) => !(KNOWN_PARAMS as readonly string[]).includes(key)),
  );
  return { location, attribution: { ...custom, ...resolved }, requestedCampaign };
}
