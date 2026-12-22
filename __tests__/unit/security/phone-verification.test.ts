/**
 * Phone Verification Tests
 * Tests for phone verification service functionality
 */

import { 
  sendPhoneOTP, 
  verifyPhoneOTP, 
  checkPhoneVerified,
  updatePhoneNumber 
} from '../../../lib/services/phone-verification-service';

// Mock Supabase
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    auth: {
      signInWithOtp: jest.fn(),
      verifyOtp: jest.fn(),
      getSession: jest.fn(),
      updateUser: jest.fn(),
    },
  },
}));

describe('Phone Verification Service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('sendPhoneOTP', () => {
    it('should successfully send OTP to valid phone number', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: { user: { id: '123' } }, error: null });

      const result = await sendPhoneOTP('+15551234567');
      
      expect(result.success).toBe(true);
      expect(result.message).toContain('sent');
      expect(supabase.auth.updateUser).toHaveBeenCalledWith({
        phone: '+15551234567',
      });
    });

    it('should format US phone numbers to E.164', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: { user: { id: '123' } }, error: null });

      await sendPhoneOTP('5551234567');
      
      expect(supabase.auth.updateUser).toHaveBeenCalledWith({
        phone: '+15551234567',
      });
    });

    it.each(['1 949 555 0123', '19495550123', '(949) 555-0123', '+1 949 555 0123'])('adds the US country code once: %s', async (typed) => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: { user: { id: '123' } }, error: null });

      await sendPhoneOTP(typed);

      expect(supabase.auth.updateUser).toHaveBeenCalledWith({ phone: '+19495550123' });
    });

    it.each([
      { code: 'phone_provider_disabled', message: 'Phone provider is disabled' },
      { message: 'Unsupported phone provider' },
    ])('says plainly that texts are unavailable: $message', async (error) => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: null, error });

      await expect(sendPhoneOTP('9495550123')).resolves.toEqual({
        success: false,
        message: "We can't text codes right now. Please try again later.",
        error: 'sms_unavailable',
      });
    });

    // The provider refusing a send can mean an outage or a number it won't text:
    // the person must be told to check the number, not only to wait.
    it.each([
      { code: 'sms_send_failed', message: 'Error sending phone change otp' },
      { message: 'Error sending confirmation OTP to provider: Invalid To Phone Number' },
    ])('tells them to check the number when the provider refuses the send: $message', async (error) => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: null, error });

      await expect(sendPhoneOTP('9495550123')).resolves.toEqual({
        success: false,
        message: "We couldn't text a code to that number. Check it's right, or try again later.",
        error: 'sms_send_failed',
      });
    });

    it('should handle rate limiting errors', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({
        data: null,
        error: { message: 'Rate limit exceeded' },
      });

      const result = await sendPhoneOTP('+15551234567');
      
      expect(result.success).toBe(false);
      expect(result.message).toContain('Too many attempts');
      expect(result.error).toBe('rate_limited');
    });

    it('should reject invalid phone numbers', async () => {
      const result = await sendPhoneOTP('123');
      
      expect(result.success).toBe(false);
      expect(result.message).toContain('valid phone number');
      expect(result.error).toBe('invalid_phone');
    });

    it('should handle network errors gracefully', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockRejectedValue(new Error('Network error'));

      const result = await sendPhoneOTP('+15551234567');
      
      expect(result.success).toBe(false);
      expect(result.message).toContain('unexpected error');
    });

    it('should format international phone numbers with + prefix to clean E.164', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: { user: { id: '123' } }, error: null });

      await sendPhoneOTP('+441234567890');
      
      expect(supabase.auth.updateUser).toHaveBeenCalledWith({
        phone: '+441234567890',
      });
    });

    it('should clean spaces and dashes from international numbers', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: { user: { id: '123' } }, error: null });

      await sendPhoneOTP('+44 1234 567890');
      
      expect(supabase.auth.updateUser).toHaveBeenCalledWith({
        phone: '+441234567890',
      });
    });

    it('should handle database errors with friendly message', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({
        data: null,
        error: { message: 'Database error saving new user' },
      });

      const result = await sendPhoneOTP('+15551234567');
      
      expect(result.success).toBe(false);
      expect(result.error).toBe('database_error');
      expect(result.message).toContain('check the format');
    });

    it('should handle leading whitespace before + in international numbers', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ data: { user: { id: '123' } }, error: null });

      await sendPhoneOTP(' +44 1234 567890');
      
      expect(supabase.auth.updateUser).toHaveBeenCalledWith({
        phone: '+441234567890',
      });
    });

    it('should reject short local numbers that are invalid for US +1 path', async () => {
      const result = await sendPhoneOTP('5551234');
      
      expect(result.success).toBe(false);
      expect(result.error).toBe('invalid_phone');
    });
  });

  describe('verifyPhoneOTP', () => {
    it('should successfully verify valid OTP', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.verifyOtp.mockResolvedValue({
        data: { user: { id: '123' }, session: { user: { id: '123' } } },
        error: null,
      });
      supabase.auth.updateUser.mockResolvedValue({ error: null });

      const result = await verifyPhoneOTP('+15551234567', '123456');
      
      expect(result.success).toBe(true);
      expect(result.message).toContain('verified successfully');
      expect(supabase.auth.verifyOtp).toHaveBeenCalledWith({
        phone: '+15551234567',
        token: '123456',
        type: 'phone_change',
      });
    });

    it('should reject invalid OTP format', async () => {
      const result = await verifyPhoneOTP('+15551234567', '12345');
      
      expect(result.success).toBe(false);
      expect(result.message).toContain('6-digit code');
      expect(result.error).toBe('invalid_token');
    });

    it('should reject non-numeric OTP', async () => {
      const result = await verifyPhoneOTP('+15551234567', 'abcdef');
      
      expect(result.success).toBe(false);
      expect(result.error).toBe('invalid_token');
    });

    it('should handle expired OTP', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.verifyOtp.mockResolvedValue({
        error: { message: 'Token expired' },
      });

      const result = await verifyPhoneOTP('+15551234567', '123456');
      
      expect(result.success).toBe(false);
      expect(result.message).toContain('expired');
      expect(result.error).toBe('token_expired');
    });

    it('should handle incorrect OTP', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.verifyOtp.mockResolvedValue({
        error: { message: 'Invalid token' },
      });

      const result = await verifyPhoneOTP('+15551234567', '123456');
      
      expect(result.success).toBe(false);
      expect(result.message).toContain('Invalid verification code');
      expect(result.error).toBe('invalid_token');
    });
  });

  describe('checkPhoneVerified', () => {
    it('should return true when phone is verified', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.getSession.mockResolvedValue({
        data: {
          session: {
            user: {
              phone: '+15551234567',
              user_metadata: { phone_verified: true },
            },
          },
        },
      });

      const result = await checkPhoneVerified();
      expect(result).toBe(true);
    });

    it('should return false when phone not verified', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.getSession.mockResolvedValue({
        data: {
          session: {
            user: {
              phone: '+15551234567',
              user_metadata: { phone_verified: false },
            },
          },
        },
      });

      const result = await checkPhoneVerified();
      expect(result).toBe(false);
    });

    it('should return false when no session', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.getSession.mockResolvedValue({
        data: { session: null },
      });

      const result = await checkPhoneVerified();
      expect(result).toBe(false);
    });

    it('should handle errors gracefully', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.getSession.mockRejectedValue(new Error('Network error'));

      const result = await checkPhoneVerified();
      expect(result).toBe(false);
    });
  });

  describe('updatePhoneNumber', () => {
    it('should successfully update phone number', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ error: null });

      const result = await updatePhoneNumber('+15551234567');
      
      expect(result.success).toBe(true);
      expect(supabase.auth.updateUser).toHaveBeenCalledWith({
        phone: '+15551234567',
        data: { phone_verified: false },
      });
    });

    it('should reset verification status when phone changes', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({ error: null });

      await updatePhoneNumber('+15551234567');
      
      expect(supabase.auth.updateUser).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { phone_verified: false },
        })
      );
    });

    it('should handle update errors', async () => {
      const { supabase } = require('../../../lib/supabase');
      supabase.auth.updateUser.mockResolvedValue({
        error: { message: 'Update failed' },
      });

      const result = await updatePhoneNumber('+15551234567');
      
      expect(result.success).toBe(false);
      expect(result.error).toBe('Update failed');
    });
  });
});

describe('Phone Verification Integration', () => {
  // Integration tests
  it.todo('should complete full verification flow');
  it.todo('should handle OTP resend correctly');
  it.todo('should enforce rate limits');
  it.todo('should handle international phone numbers');
});
