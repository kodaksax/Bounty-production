import * as Device from 'expo-device';
import { Platform } from 'react-native';
import { supabase } from '../supabase';

export interface UserDevice {
    id: string;
    user_id: string;
    device_name: string;
    device_type: string;
    ip_address?: string;
    last_active: string;
    is_current?: boolean;
    created_at: string;
    is_active: boolean;
}

const DEVICE_ID_KEY = 'bounty_device_id';

export const deviceService = {
    /**
     * Register the current device or update its last active timestamp
     */
    async registerCurrentDevice(): Promise<void> {
        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) return;

            // Get unique device ID (or generate one and store it if needed)
            // For simplicity, we'll try to use a persistent ID from expo-application or fall back to a generated one stored in SecureStore if strictly needed.
            // But for this implementation, we will rely on finding a device by its properties or creating a new one for each session if we lack a strict unique hardware ID that persists safely.
            // To strictly verify "this device", we would typically store a UUID in SecureStore.
            // Let's assume we create a new session record for each login, or update 'is_current' if we can identify it.

            const deviceName = Device.modelName || `Unknown ${Platform.OS} Device`;
            const deviceType = getDeviceType();

            // Simple implementation: Insert a new record on login, or update if we stored an ID locally.
            // For now, let's just insert/update based on a loose heuristic or just insert a new "active" session.
            // Pruning old sessions might be needed later.

            // Let's try to fetch if we have a device for this user with this name (simple heuristic)
            // A robust implementation would store a generated 'local_device_id' in SecureStore.

            const { data: existingDevice } = await supabase
                .from('user_devices')
                .select('*')
                .eq('user_id', user.id)
                .eq('device_name', deviceName)
                .eq('is_active', true)
                .order('last_active', { ascending: false })
                .limit(1)
                .single();

            if (existingDevice) {
                // Update last active
                await supabase
                    .from('user_devices')
                    .update({
                        last_active: new Date().toISOString(),
                        is_active: true
                    })
                    .eq('id', existingDevice.id);
            } else {
                // Create new
                await supabase
                    .from('user_devices')
                    .insert({
                        user_id: user.id,
                        device_name: deviceName,
                        device_type: deviceType,
                        is_active: true,
                        last_active: new Date().toISOString()
                    });
            }
        } catch (error) {
            console.error('[DeviceService] Error registering device:', error);
        }
    },

    /**
     * Get all active devices for current user
     */
    async getDevices(): Promise<UserDevice[]> {
        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (!user) return [];

            const { data, error } = await supabase
                .from('user_devices')
                .select('*')
                .eq('user_id', user.id)
                .eq('is_active', true)
                .order('last_active', { ascending: false });

            if (error) throw error;

            // Mark current device
            const currentDeviceName = Device.modelName || `Unknown ${Platform.OS} Device`;

            return (data || []).map(device => ({
                ...device,
                is_current: device.device_name === currentDeviceName // Simple heuristic for now
            }));
        } catch (error) {
            console.error('[DeviceService] Error fetching devices:', error);
            return [];
        }
    },

    /**
     * Ends every other session on the account. This device stays signed in.
     *
     * The others can't renew from that moment; one that is open keeps working
     * until its current token runs out (jwt_expiry, one hour). It replaced
     * "Revoke", which only set `is_active` on a row of this list: nothing ever
     * read it, so a lost phone stayed signed in while its owner was told
     * otherwise. The list is per phone model, so it can't name one session.
     *
     * Pushes go by the phone's address, not its session, so those addresses are
     * removed too: a lost phone would go on showing messages. This phone then
     * adds its own back.
     *
     * False when the server didn't confirm it.
     */
    async signOutOtherDevices(): Promise<boolean> {
        try {
            const { error } = await supabase.auth.signOut({ scope: 'others' });
            if (error) throw error;
        } catch (error) {
            console.error('[DeviceService] Error signing out other devices:', error);
            return false;
        }
        try {
            const { data: { user } } = await supabase.auth.getUser();
            if (user) {
                const { error } = await supabase.from('push_tokens').delete().eq('profile_id', user.id);
                if (error) throw error;
            }
            const { notificationService } = await import('./notification-service');
            await notificationService.requestPermissionsAndRegisterToken({ prompt: false });
        } catch (error) {
            console.warn('[DeviceService] Could not stop pushes to the other devices:', error);
        }
        try {
            // Only tidies the list; the sessions above are what counted.
            const { data: { user } } = await supabase.auth.getUser();
            const currentDeviceName = Device.modelName || `Unknown ${Platform.OS} Device`;
            if (user) {
                await supabase
                    .from('user_devices')
                    .update({ is_active: false })
                    .eq('user_id', user.id)
                    .neq('device_name', currentDeviceName);
            }
        } catch (error) {
            console.warn('[DeviceService] Could not update the device list:', error);
        }
        return true;
    }
};

function getDeviceType(): string {
    const width = typeof window !== 'undefined' ? window.innerWidth : 0;
    if (Platform.OS === 'web') return 'Web Browser';
    if (Platform.OS === 'ios' || Platform.OS === 'android') {
        // Very rough check, relying on Device module is better if available
        // @ts-ignore
        const deviceType = Device.deviceType;
        // @ts-ignore
        if (deviceType === Device.DeviceType.TABLET) return 'Tablet';
        return 'Mobile';
    }
    return 'Desktop';
}
