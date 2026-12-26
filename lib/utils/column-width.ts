/** Wider windows than this (a laptop, a tablet on its side) get a centred column. */
const COLUMN_BREAKPOINT = 768;
const APP_WIDTH = 720;
const FORM_WIDTH = 480;

/** The column's max width for a route group, or null to use the whole window. */
export function columnWidth(windowWidth: number, routeGroup: string | undefined): number | null {
  if (windowWidth <= COLUMN_BREAKPOINT) return null;
  // Staff screens are lists and tables, which use the room.
  if (routeGroup === 'admin') return null;
  return routeGroup === 'auth' || routeGroup === 'onboarding' ? FORM_WIDTH : APP_WIDTH;
}
