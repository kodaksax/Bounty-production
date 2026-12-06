/**
 * accept-bounty-request passes back only the machine code of a failed
 * fn_accept_bounty_request call (BE-13), in the shape the app's parser reads.
 */
import { safeRpcDetails } from '../../supabase/functions/accept-bounty-request/logic';
import { parseAcceptEdgeResponse } from '../../lib/services/accept-request-edge';

const postgrest = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ code, message, details: null, hint: null, ...extra });

describe('safeRpcDetails', () => {
  it('keeps a machine code and its SQLSTATE, which the app classifies by', () => {
    const details = safeRpcDetails(postgrest('P0001', 'insufficient_funds_for_escrow'));
    expect(JSON.parse(details)).toEqual({ code: 'P0001', message: 'insufficient_funds_for_escrow' });

    const parsed = parseAcceptEdgeResponse(402, JSON.stringify({ error: 'Payment required', details }));
    expect(parsed.error).toMatchObject({ message: 'insufficient_funds_for_escrow', code: 'P0001', status: 402 });
  });

  it('drops prose, ids, hints and details', () => {
    const details = safeRpcDetails(
      postgrest('P0001', 'Cannot reserve escrow: poster profile 3f1c0a2e-1111-4111-8111-111111111111 not found', {
        details: 'Key (poster_id)=(3f1c0a2e-...) is not present',
        hint: 'select * from profiles',
      })
    );
    expect(details).not.toMatch(/3f1c0a2e|profiles|Key \(/);
    expect(JSON.parse(details)).toEqual({ code: 'P0001', message: 'rpc_failed' });
  });

  it('handles a non-JSON body', () => {
    expect(JSON.parse(safeRpcDetails('<html>502 Bad Gateway</html>'))).toEqual({ message: 'rpc_failed' });
    expect(JSON.parse(safeRpcDetails('request_not_pending'))).toEqual({ message: 'request_not_pending' });
    expect(JSON.parse(safeRpcDetails(null))).toEqual({ message: 'rpc_failed' });
  });
});
