import type { MomentAction, MomentDefinition } from './types';

/**
 * Where accepting a `navigate` moment goes: the route built from the metadata
 * it was queued with when the definition has `routeFor` (a moment about one
 * bounty opens that bounty), otherwise the static `action.route`.
 */
export function momentRoute(
  def: Pick<MomentDefinition, 'routeFor'>,
  action: Extract<MomentAction, { type: 'navigate' }>,
  metadata: Record<string, unknown> | undefined
): string {
  return def.routeFor?.(metadata) ?? action.route;
}
