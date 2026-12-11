// app/admin/liquidity-board.tsx — old link. The Liquidity Board is now
// Today's Liquidity filter (admin_needs_attention B2 / B6 / B7, OPS-01).
import { Redirect } from 'expo-router';
import React from 'react';
import { ROUTES } from '../../lib/routes';

export default function AdminLiquidityBoardRedirect() {
  return <Redirect href={ROUTES.ADMIN.TODAY_FILTERED('liquidity') as never} />;
}
